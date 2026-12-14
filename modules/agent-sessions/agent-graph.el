;;; agent-graph.el --- Local agent graph collector lifecycle  -*- lexical-binding: t; -*-

;; This file deliberately uses lexical binding.  Load it normally (for example
;; with `load-file'); do not evaluate its forms from the dynamically-bound
;; agent-sessions integration with `lexical-binding' nil.

;;; Commentary:

;; Explicit lifecycle and read-only viewing for the Node agent graph collector.
;; Requiring this file has no side effects: `bp/agent-graph-install' copies the
;; Pi extension and starts the collector, while `bp/agent-graph-start' only
;; starts it.  Only process handles created here are ever stopped.

;;; Code:

(require 'cl-lib)
(require 'json)
(require 'seq)
(require 'subr-x)
(require 'url)

(defgroup agent-graph nil
  "Local collection and viewing of agent graph events."
  :group 'tools)

(defconst bp/agent-graph--dir
  (if (boundp 'bp/agent-sessions--dir)
      bp/agent-sessions--dir
    (file-name-directory (or load-file-name buffer-file-name default-directory)))
  "Directory containing the agent graph Node programs and Pi extension.")

(defcustom bp/agent-graph-node-executable "node"
  "Node executable used to run the local graph collector.
This is an executable name or path, not a shell command."
  :type 'string
  :group 'agent-graph)

(defcustom bp/agent-graph-port 38765
  "Loopback TCP port requested for the graph collector.
Zero asks the operating system for a free port, which is useful for isolated
sessions and tests.  The selected port is recorded in the transport file."
  :type 'integer
  :group 'agent-graph)

(defcustom bp/agent-graph-db-file
  (if (boundp 'bp/agent-sessions-db-file)
      bp/agent-sessions-db-file
    (expand-file-name "agent-sessions.db" user-emacs-directory))
  "SQLite database used by the graph collector."
  :type 'file
  :group 'agent-graph)

(defcustom bp/agent-graph-outbox-root
  (expand-file-name "~/.pi/agent/graph-outbox")
  "Root directory containing agents' durable graph event outboxes."
  :type 'directory
  :group 'agent-graph)

(defcustom bp/agent-graph-transport-file
  (expand-file-name "~/.pi/agent/graph-transport.json")
  "JSON file through which the collector publishes its local endpoint."
  :type 'file
  :group 'agent-graph)

(defcustom bp/agent-graph-pi-extension-file
  (expand-file-name "~/.pi/agent/extensions/agent-graph-pi.ts")
  "Destination of the installed agent graph Pi extension."
  :type 'file
  :group 'agent-graph)

(defcustom bp/agent-graph-startup-timeout 5.0
  "Maximum seconds to wait for startup information after launching Node."
  :type 'number
  :group 'agent-graph)

(defcustom bp/agent-graph-request-timeout 3.0
  "Maximum seconds for a read-only local graph HTTP request."
  :type 'number
  :group 'agent-graph)

(defcustom bp/agent-graph-request-max-bytes (* 4 1024 1024)
  "Maximum response size accepted by `bp/agent-graph--request'."
  :type 'integer
  :group 'agent-graph)

(defvar bp/agent-graph--process nil
  "The collector child most recently started by this Emacs, if still relevant.
A non-nil value is never, by itself, evidence of ownership: the process must
also have its `bp/agent-graph-owned' property set by `bp/agent-graph-start'.")

(defconst bp/agent-graph--diagnostic-buffer-name "*agent-graph diagnostics*")
(defconst bp/agent-graph--stdout-limit (* 1024 1024))

;; The server program's CLI gets its paths from the environment but its port
;; from GraphServer's options.  This small, fixed ESM entry point supplies that
;; option without generating shell syntax or modifying the shared server file.
(defconst bp/agent-graph--node-entry
  "import(process.env.AGENT_GRAPH_SERVER).then(({main}) => main({port:Number(process.env.AGENT_GRAPH_PORT ?? 38765)})).catch(error => { console.error(error); process.exitCode = 1; });")

(defun bp/agent-graph--diagnostics ()
  "Return the diagnostic buffer used for collector stderr and lifecycle notes."
  (or (get-buffer bp/agent-graph--diagnostic-buffer-name)
      (with-current-buffer (get-buffer-create bp/agent-graph--diagnostic-buffer-name)
        (fundamental-mode)
        (current-buffer))))

(defun bp/agent-graph--diagnose (format-string &rest arguments)
  "Append a diagnostic message without displaying a buffer or echoing a message.
FORMAT-STRING and ARGUMENTS have the same meaning as for `format'."
  (with-current-buffer (bp/agent-graph--diagnostics)
    (goto-char (point-max))
    (insert (apply #'format format-string arguments))
    (unless (bolp) (insert "\n"))))

(defun bp/agent-graph--startup-line (process line)
  "Consume one collector startup LINE from PROCESS."
  (condition-case error-data
      (let* ((startup (json-read-from-string line))
             (transport (alist-get 'transport startup)))
        (process-put process 'bp/agent-graph-startup startup)
        (when (stringp transport)
          (process-put process 'bp/agent-graph-transport transport))
        ;; A reused child is just a short-lived client of an already-running
        ;; collector.  Its exit must never be interpreted as stopping that
        ;; collector, and this Emacs must not retain it as its server child.
        (when (eq (alist-get 'reused startup) t)
          (process-put process 'bp/agent-graph-reused t)
          (when (eq bp/agent-graph--process process)
            (setq bp/agent-graph--process nil))))
    (error
     (bp/agent-graph--diagnose "Unrecognised collector stdout: %s (%s)\n"
                               line (error-message-string error-data)))))

(defun bp/agent-graph--filter (process chunk)
  "Accumulate startup JSON emitted by PROCESS in CHUNK.
The filter is asynchronous, so an arbitrarily noisy child cannot delay return
from `bp/agent-graph-start'.  Startup output has a fixed memory bound."
  (let ((pending (concat (or (process-get process 'bp/agent-graph-stdout) "")
                         chunk)))
    (while (string-match "\n" pending)
      (let ((line (substring pending 0 (match-beginning 0))))
        (setq pending (substring pending (match-end 0)))
        (when (string-suffix-p "\r" line)
          (setq line (substring line 0 -1)))
        (unless (string-empty-p (string-trim line))
          (bp/agent-graph--startup-line process line))))
    (if (> (length pending) bp/agent-graph--stdout-limit)
        (progn
          (process-put process 'bp/agent-graph-stdout nil)
          (bp/agent-graph--diagnose
           "Collector stdout exceeded startup limit; stopping owned child.\n")
          (when (process-live-p process)
            (delete-process process)))
      (process-put process 'bp/agent-graph-stdout pending))))

(defun bp/agent-graph--sentinel (process event)
  "Record PROCESS termination EVENT and forget that exact child."
  (bp/agent-graph--diagnose "Collector %s: %s" (process-name process) event)
  (when (eq bp/agent-graph--process process)
    (setq bp/agent-graph--process nil)))

(defun bp/agent-graph--server-script ()
  "Return the graph server script shipped beside this library."
  (expand-file-name "agent-graph-server.mjs" bp/agent-graph--dir))

;;;###autoload
(defun bp/agent-graph-start ()
  "Start the local graph collector if needed and return its child process.
Return immediately; startup JSON is handled by the process filter.  Repeated
calls while the same child is live return that identical process.  Node's own
transport check reuses a healthy matching collector instead of binding a
second port.

The executable, paths and numeric port are passed directly as argv and process
environment entries, never through a shell."
  (if (process-live-p bp/agent-graph--process)
      bp/agent-graph--process
    (setq bp/agent-graph--process nil)
    (unless (integerp bp/agent-graph-port)
      (user-error "Agent graph port must be an integer"))
    (unless (<= 0 bp/agent-graph-port 65535)
      (user-error "Agent graph port must be between 0 and 65535"))
    (let ((server (bp/agent-graph--server-script)))
      (unless (file-readable-p server)
        (user-error "Agent graph server is not readable: %s" server))
      (unless (executable-find bp/agent-graph-node-executable)
        (user-error "Agent graph Node executable not found: %s"
                    bp/agent-graph-node-executable))
      (let ((process-environment (copy-sequence process-environment))
            process)
        (setenv "AGENT_GRAPH_SERVER" server)
        (setenv "AGENT_GRAPH_DB" (expand-file-name bp/agent-graph-db-file))
        (setenv "AGENT_GRAPH_OUTBOX_ROOT"
                (expand-file-name bp/agent-graph-outbox-root))
        (setenv "AGENT_GRAPH_TRANSPORT"
                (expand-file-name bp/agent-graph-transport-file))
        (setenv "AGENT_GRAPH_PORT" (number-to-string bp/agent-graph-port))
        (setq process
              (make-process
               :name "agent-graph-collector"
               :buffer nil
               :command (list bp/agent-graph-node-executable
                              "--eval" bp/agent-graph--node-entry)
               :coding 'utf-8-unix
               :connection-type 'pipe
               :noquery t
               :filter #'bp/agent-graph--filter
               :sentinel #'bp/agent-graph--sentinel
               :stderr (bp/agent-graph--diagnostics)))
        ;; This property, not a process name or PID search, is the ownership
        ;; record used by stop and kill-emacs-hook.
        (process-put process 'bp/agent-graph-owned t)
        (setq bp/agent-graph--process process)
        (unless (member #'bp/agent-graph--shutdown kill-emacs-hook)
          (add-hook 'kill-emacs-hook #'bp/agent-graph--shutdown))
        process))))

(defun bp/agent-graph-stop ()
  "Stop only the owned live collector child, if there is one.
Never search for processes by name and never signal another Emacs or an
already-running collector that was merely reused.  Return non-nil when this
call stopped a live child."
  (let ((process bp/agent-graph--process))
    (setq bp/agent-graph--process nil)
    (remove-hook 'kill-emacs-hook #'bp/agent-graph--shutdown)
    (when (and (processp process)
               (process-get process 'bp/agent-graph-owned)
               (process-live-p process))
      ;; Do not let normal sentinel bookkeeping obscure this synchronous,
      ;; handle-specific shutdown.  `delete-process' acts on PROCESS alone.
      (set-process-filter process nil)
      (set-process-sentinel process nil)
      (delete-process process)
      t)))

(defun bp/agent-graph--shutdown ()
  "Kill-emacs-hook entry which stops only our graph child."
  (bp/agent-graph-stop))

(defun bp/agent-graph--read-transport (&optional file)
  "Read transport FILE, defaulting to `bp/agent-graph-transport-file'."
  (json-read-file (or file bp/agent-graph-transport-file)))

(defun bp/agent-graph--await-transport (&optional process)
  "Wait boundedly for startup from PROCESS and return its parsed transport.
With no PROCESS, just read the configured transport file."
  (if (not process)
      (bp/agent-graph--read-transport)
    (let ((deadline (+ (float-time) bp/agent-graph-startup-timeout))
          startup)
      (while (and (not startup)
                  (process-live-p process)
                  (< (float-time) deadline))
        (accept-process-output process 0.05)
        (setq startup (process-get process 'bp/agent-graph-startup)))
      (unless startup
        (user-error "Agent graph collector did not report startup; see %s"
                    bp/agent-graph--diagnostic-buffer-name))
      (bp/agent-graph--read-transport
       (or (process-get process 'bp/agent-graph-transport)
           (alist-get 'transport startup)
           bp/agent-graph-transport-file)))))

(defun bp/agent-graph--local-url (url-string)
  "Validate and return a parsed loopback HTTP URL-STRING."
  (let ((url (url-generic-parse-url url-string)))
    (unless (and (equal (url-type url) "http")
                 (member (downcase (or (url-host url) ""))
                         '("127.0.0.1" "localhost" "::1"))
                 (not (url-user url)))
      (user-error "Agent graph endpoint is not loopback HTTP: %s" url-string))
    url))

(defun bp/agent-graph--request-url (transport path)
  "Build a local request URL from TRANSPORT and absolute PATH."
  (unless (and (stringp path)
               (string-prefix-p "/" path)
               (not (string-prefix-p "//" path))
               (not (string-match-p "[\r\n]" path)))
    (user-error "Agent graph request path must be one absolute local path"))
  (let* ((parsed (bp/agent-graph--local-url (alist-get 'url transport)))
         (host (url-host parsed))
         (port (or (url-port parsed) 80)))
    (format "http://%s:%d%s"
            (if (string-match-p ":" host) (concat "[" host "]") host)
            port path)))

(defun bp/agent-graph--response-error (buffer)
  "Return a short HTTP status description for response BUFFER."
  (with-current-buffer buffer
    (goto-char (point-min))
    (if (looking-at "HTTP/[0-9.]+ +\\([0-9]+\\)[^\n]*")
        (match-string 0)
      "invalid HTTP response")))

;;;###autoload
(defun bp/agent-graph--request (path &optional transport)
  "Perform a bounded, read-only GET to PATH on the local graph server.
TRANSPORT is a parsed transport alist; by default read the configured file.
Return the decoded JSON object.  Redirects and non-loopback endpoints are
rejected, no request body is sent, and both response time and size are bounded.
Tests can fake this function without creating a network process."
  (let* ((transport (or transport (bp/agent-graph--read-transport)))
         (token (alist-get 'token transport))
         (url-string (bp/agent-graph--request-url transport path)))
    (unless (and (stringp token) (not (string-empty-p token)))
      (user-error "Agent graph transport has no token"))
    (let ((url-request-method "GET")
          (url-request-data nil)
          (url-request-extra-headers
           `(("X-Agent-Graph-Token" . ,token)
             ("Accept" . "application/json")))
          (url-max-redirections 0)
          (url-show-status nil)
          buffer)
      (setq buffer (url-retrieve-synchronously
                    url-string t t bp/agent-graph-request-timeout))
      (unless (buffer-live-p buffer)
        (error "Agent graph GET timed out: %s" path))
      (unwind-protect
          (with-current-buffer buffer
            (when (> (buffer-size) bp/agent-graph-request-max-bytes)
              (error "Agent graph response exceeded %d bytes"
                     bp/agent-graph-request-max-bytes))
            (goto-char (point-min))
            (unless (looking-at "HTTP/[0-9.]+ +\\([0-9]+\\)")
              (error "Agent graph GET returned invalid HTTP response"))
            (let ((status (string-to-number (match-string 1))))
              (unless (<= 200 status 299)
                (error "Agent graph GET %s failed: %s"
                       path (bp/agent-graph--response-error buffer)))
              (unless (re-search-forward "\r?\n\r?\n" nil t)
                (error "Agent graph GET returned no HTTP body boundary"))
              (json-read)))
        (when (buffer-live-p buffer)
          (kill-buffer buffer))))))

;;;###autoload
(defun bp/agent-graph-current-text (&optional transport)
  "Return the server's pretty text rendering of the current agent graph.
TRANSPORT is an optional already-parsed transport alist."
  (let ((response (bp/agent-graph--request "/graph/text" transport))
        text)
    (setq text (alist-get 'text response))
    (unless (stringp text)
      (error "Agent graph /graph/text response did not contain text"))
    text))

;;;###autoload
(defun bp/agent-graph-view ()
  "Ensure the collector is starting, then browse its transport's view URL.
Startup is awaited only up to `bp/agent-graph-startup-timeout'; all collector
stdout and stderr stay out of the model or terminal composer."
  (interactive)
  (let* ((process (bp/agent-graph-start))
         (transport (bp/agent-graph--await-transport process))
         (base (alist-get 'view_url transport))
         (token (alist-get 'token transport))
         ;; The collector answers a bare /graph with 401.  The bootstrap
         ;; token is traded by the page for an HttpOnly cookie at once.
         (view-url (cond ((not (stringp base)) nil)
                         ((string-match-p "[?&]token=" base) base)
                         ((stringp token)
                          (format "%s?token=%s" base (url-hexify-string token))))))
    (unless view-url
      (error "Agent graph transport has no usable view_url"))
    (bp/agent-graph--local-url view-url)
    (browse-url view-url)
    view-url))

(defun bp/agent-graph--install-pi-extension ()
  "Atomically install the bundled Pi extension with mode 0600 and return its path.
Re-running replaces our destination with the current bundled source, so this
operation is idempotent and self-healing.  No other Pi file is touched."
  (let ((source (expand-file-name "agent-graph-pi.ts" bp/agent-graph--dir))
        (destination (expand-file-name bp/agent-graph-pi-extension-file))
        temporary)
    (unless (file-readable-p source)
      (user-error "Agent graph Pi extension is not readable: %s" source))
    (make-directory (file-name-directory destination) t)
    (unwind-protect
        (progn
          (setq temporary (make-temp-file
                           (expand-file-name ".agent-graph-pi-"
                                             (file-name-directory destination))
                           nil ".tmp"))
          (copy-file source temporary t)
          (set-file-modes temporary #o600)
          (rename-file temporary destination t)
          (setq temporary nil)
          destination)
      (when temporary
        (ignore-errors (delete-file temporary))))))

;;;###autoload
(defun bp/agent-graph-install ()
  "Install the bundled Pi extension and start the local graph collector.
This command is explicit; loading `agent-graph' never installs or starts
anything.  Return the collector child process."
  (interactive)
  (bp/agent-graph--install-pi-extension)
  (prog1 (bp/agent-graph-start)
    (when (called-interactively-p 'interactive)
      (message "Agent graph Pi extension installed; collector starting"))))

(provide 'agent-graph)
;;; agent-graph.el ends here
