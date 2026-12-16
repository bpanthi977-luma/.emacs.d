;;; agent-graph-lifecycle-test.el --- Isolated agent graph lifecycle tests  -*- lexical-binding: t; -*-

;;; Code:

(require 'ert)
(require 'cl-lib)
(require 'json)
(require 'agent-graph)

(defmacro bp/agent-graph-test--with-temp-directory (&rest body)
  "Run BODY with `directory' bound to a removed-on-exit temporary directory."
  (declare (indent 0) (debug t))
  `(let ((directory (make-temp-file "agent-graph-test-" t)))
     (unwind-protect
         (progn ,@body)
       (ignore-errors (delete-directory directory t)))))

(defun bp/agent-graph-test--write-json (file value)
  "Write VALUE as JSON to FILE, creating its parent directory."
  (make-directory (file-name-directory file) t)
  (with-temp-file file
    (insert (json-encode value) "\n")))

(defun bp/agent-graph-test--transport (root &optional host)
  "Return and persist a test transport under ROOT using HOST."
  (let ((transport
         `((url . ,(format "http://%s:43123/hook/graph/event" (or host "127.0.0.1")))
           (token . "fixture-token")
           (view_url . ,(format "http://%s:43123/graph" (or host "127.0.0.1")))
           (pid . 12345))))
    (let ((file (expand-file-name "transport.json" root)))
      (bp/agent-graph-test--write-json file transport)
      transport)))

(defun bp/agent-graph-test--http-buffer (body &optional status)
  "Return a new HTTP response buffer containing JSON BODY and STATUS."
  (let ((buffer (generate-new-buffer " *agent-graph-http-fixture*")))
    (with-current-buffer buffer
      (insert (format "HTTP/1.1 %s\r\nContent-Type: application/json\r\n\r\n"
                      (or status "200 OK"))
              (json-encode body)))
    buffer))

(ert-deftest bp/agent-graph-install-pi-extension-is-atomic-safe-and-idempotent ()
  (bp/agent-graph-test--with-temp-directory
    (let* ((source-root (expand-file-name "module/" directory))
           (bp/agent-graph--dir source-root)
           (bp/agent-graph-pi-extension-file
            (expand-file-name "pi/agent/extensions/agent-graph-pi.ts" directory)))
      (make-directory source-root t)
      (with-temp-file (expand-file-name "agent-graph-pi.ts" source-root)
        (insert "// first fixture\n"))
      (should (equal (bp/agent-graph--install-pi-extension)
                     (expand-file-name bp/agent-graph-pi-extension-file)))
      (should (file-exists-p bp/agent-graph-pi-extension-file))
      (should (= (logand (file-modes bp/agent-graph-pi-extension-file) #o777) #o600))
      (with-temp-file bp/agent-graph-pi-extension-file
        (insert "stale destination\n"))
      (set-file-modes bp/agent-graph-pi-extension-file #o644)
      (should (equal (bp/agent-graph--install-pi-extension)
                     (expand-file-name bp/agent-graph-pi-extension-file)))
      (with-temp-buffer
        (insert-file-contents bp/agent-graph-pi-extension-file)
        (should (equal (buffer-string) "// first fixture\n")))
      (should (= (logand (file-modes bp/agent-graph-pi-extension-file) #o777) #o600))
      (should-not
       (directory-files (file-name-directory bp/agent-graph-pi-extension-file)
                        nil "\\`\\.agent-graph-pi-")))))

(ert-deftest bp/agent-graph-start-is-idempotent-and-stop-uses-owned-handle ()
  (bp/agent-graph-test--with-temp-directory
    (let ((executable (expand-file-name "fixture-node" directory))
          (bp/agent-graph-db-file (expand-file-name "test.db" directory))
          (bp/agent-graph-outbox-root (expand-file-name "outbox/" directory))
          (bp/agent-graph-transport-file
           (expand-file-name "transport.json" directory))
          (bp/agent-graph-port 0))
      (with-temp-file executable
        (insert "#!/bin/sh\n"
                "printf '%s\\n' '"
                (json-encode
                 `((reused . :json-false)
                   (transport . ,bp/agent-graph-transport-file)
                   (url . "http://127.0.0.1:43210")))
                "'\nexec /bin/cat >/dev/null\n"))
      (set-file-modes executable #o700)
      (let ((bp/agent-graph-node-executable executable)
            process)
        (unwind-protect
            (progn
              (setq process (bp/agent-graph-start))
              (should (process-live-p process))
              (should (process-get process 'bp/agent-graph-owned))
              (should (eq (bp/agent-graph-start) process))
              (let ((deadline (+ (float-time) 2.0)))
                (while (and (not (process-get process 'bp/agent-graph-startup))
                            (< (float-time) deadline))
                  (accept-process-output process 0.02)))
              (should (process-get process 'bp/agent-graph-startup))
              (should (eq (alist-get 'reused
                                     (process-get process 'bp/agent-graph-startup))
                          :json-false))
              (should (bp/agent-graph-stop))
              (should-not (process-live-p process))
              (should-not bp/agent-graph--process))
          (bp/agent-graph-stop))))))

(ert-deftest bp/agent-graph-stop-does-not-kill-an-unowned-process ()
  (let ((process (make-process :name "agent-graph-test-unowned"
                               :buffer nil
                               :command (list (executable-find "cat"))
                               :noquery t)))
    (unwind-protect
        (let ((bp/agent-graph--process process))
          (should-not (process-get process 'bp/agent-graph-owned))
          (should-not (bp/agent-graph-stop))
          (should (process-live-p process))
          (should-not bp/agent-graph--process))
      ;; Fixture cleanup deliberately uses this exact temporary handle too.
      (when (process-live-p process)
        (delete-process process)))))

(ert-deftest bp/agent-graph-current-text-uses-bounded-tokenized-get ()
  (bp/agent-graph-test--with-temp-directory
    (let* ((transport (bp/agent-graph-test--transport directory))
           (bp/agent-graph-transport-file (expand-file-name "transport.json" directory))
           (bp/agent-graph-request-timeout 1.25)
           captured-url
           captured-method
           captured-headers
           captured-data
           captured-timeout
           captured-redirects)
      (cl-letf (((symbol-function 'url-retrieve-synchronously)
                 (lambda (url-string _silent _inhibit-cookies timeout)
                   (setq captured-url url-string
                         captured-method url-request-method
                         captured-headers url-request-extra-headers
                         captured-data url-request-data
                         captured-timeout timeout
                         captured-redirects url-max-redirections)
                   (bp/agent-graph-test--http-buffer
                    '((text . "Agent graph — current\n  one node\n"))))))
        (should (equal (bp/agent-graph-current-text)
                       "Agent graph — current\n  one node\n"))
        (should (equal captured-url "http://127.0.0.1:43123/graph/text"))
        (should (equal captured-method "GET"))
        (should-not captured-data)
        (should (equal (assoc "X-Agent-Graph-Token" captured-headers)
                       '("X-Agent-Graph-Token" . "fixture-token")))
        (should (= captured-timeout 1.25))
        (should (= captured-redirects 0))
        (should (equal (bp/agent-graph-current-text transport)
                       "Agent graph — current\n  one node\n"))))))

(ert-deftest bp/agent-graph-request-refuses-non-loopback-before-network ()
  (let ((network-called nil))
    (cl-letf (((symbol-function 'url-retrieve-synchronously)
               (lambda (&rest _ignored)
                 (setq network-called t)
                 nil)))
      (should-error
       (bp/agent-graph--request
        "/graph/text" '((url . "http://example.invalid/hook/graph/event")
                        (token . "not-used")))
       :type 'user-error)
      (should-not network-called)
      (should-error
       (bp/agent-graph--request
        "//example.invalid/graph/text"
        '((url . "http://127.0.0.1:32123/hook/graph/event")
          (token . "not-used")))
       :type 'user-error)
      (should-not network-called))))

(ert-deftest bp/agent-graph-request-rejects-http-errors-and-oversize-bodies ()
  (let ((transport '((url . "http://127.0.0.1:32123/hook/graph/event")
                     (token . "fixture-token"))))
    (cl-letf (((symbol-function 'url-retrieve-synchronously)
               (lambda (&rest _ignored)
                 (bp/agent-graph-test--http-buffer
                  '((error . "unauthorized")) "401 Unauthorized"))))
      (should-error (bp/agent-graph--request "/graph/text" transport)))
    (let ((bp/agent-graph-request-max-bytes 32))
      (cl-letf (((symbol-function 'url-retrieve-synchronously)
                 (lambda (&rest _ignored)
                   (bp/agent-graph-test--http-buffer
                    '((text . "this response is deliberately too large"))))))
        (should-error (bp/agent-graph--request "/graph/text" transport))))))

(ert-deftest bp/agent-graph-view-ensures-server-and-opens-transport-view-url ()
  (let ((transport '((url . "http://127.0.0.1:31111/hook/graph/event")
                     (token . "fixture-token")
                     (view_url . "http://127.0.0.1:31111/graph")))
        start-called
        await-process
        browsed)
    (cl-letf (((symbol-function 'bp/agent-graph-start)
               (lambda ()
                 (setq start-called t)
                 'fixture-process))
              ((symbol-function 'bp/agent-graph--await-transport)
               (lambda (process)
                 (setq await-process process)
                 transport))
              ((symbol-function 'bp/agent-graph--stale-p) #'ignore)
              ((symbol-function 'browse-url)
               (lambda (url-string &rest _ignored)
                 (setq browsed url-string))))
      ;; /graph without credentials is 401 by design: the browser is handed
      ;; the one-time bootstrap URL, which the page trades for an HttpOnly
      ;; cookie before replacing its location with the bare /graph.
      (should (equal (bp/agent-graph-view)
                     "http://127.0.0.1:31111/graph?token=fixture-token"))
      (should start-called)
      (should (eq await-process 'fixture-process))
      (should (equal browsed "http://127.0.0.1:31111/graph?token=fixture-token"))
      ;; A transport that already carries the bootstrap token is used as is.
      (setf (alist-get 'view_url transport)
            "http://127.0.0.1:31111/graph?token=fixture-token")
      (should (equal (bp/agent-graph-view)
                     "http://127.0.0.1:31111/graph?token=fixture-token")))))

(ert-deftest bp/agent-graph-view-restarts-only-an-outdated-owned-collector ()
  (let ((transport '((url . "http://127.0.0.1:31111/hook/graph/event")
                     (token . "fixture-token")
                     (view_url . "http://127.0.0.1:31111/graph")))
        (health '((ok . t) (code_current . t)))
        operations owned)
    (cl-letf (((symbol-function 'bp/agent-graph-start)
               (lambda ()
                 (push 'start operations)
                 (let ((process (make-pipe-process :name "agent-graph-fixture"
                                                   :noquery t)))
                   (process-put process 'bp/agent-graph-owned owned)
                   process)))
              ((symbol-function 'bp/agent-graph--await-transport)
               (lambda (_process) transport))
              ((symbol-function 'bp/agent-graph--request)
               (lambda (path _transport)
                 (should (equal path "/graph/health"))
                 (push 'health operations)
                 (prog1 health
                   ;; A restarted collector loads the code now on disk.
                   (when (memq 'stop operations)
                     (setq health '((ok . t) (code_current . t)))))))
              ((symbol-function 'bp/agent-graph-stop)
               (lambda () (push 'stop operations) t))
              ((symbol-function 'browse-url) #'ignore))
      (unwind-protect
          (progn
            ;; Current code: open the view as is.
            (bp/agent-graph-view)
            (should (equal (nreverse operations) '(start health)))
            ;; Outdated and owned by this Emacs: stop, start again.
            (setq operations nil owned t
                  health '((ok . t) (code_current . :json-false)))
            (bp/agent-graph-view)
            (should (equal (nreverse operations) '(start health stop start)))
            ;; A collector from before the report counts as outdated.
            (setq operations nil health '((ok . t)))
            (bp/agent-graph-view)
            (should (equal (nreverse operations) '(start health stop start)))
            ;; Outdated but started elsewhere: reuse it, never stop it.
            (setq operations nil owned nil
                  health '((ok . t) (code_current . :json-false)))
            (bp/agent-graph-view)
            (should (equal (nreverse operations) '(start health)))
            ;; Unreadable health is no reason to restart.
            (setq operations nil owned t)
            (cl-letf (((symbol-function 'bp/agent-graph--request)
                       (lambda (&rest _) (push 'health operations)
                         (error "Agent graph GET timed out"))))
              (bp/agent-graph-view))
            (should (equal (nreverse operations) '(start health))))
        (dolist (process (process-list))
          (when (string-prefix-p "agent-graph-fixture" (process-name process))
            (delete-process process)))))))

(ert-deftest bp/agent-graph-install-is-explicit-install-then-start ()
  (let (operations)
    (cl-letf (((symbol-function 'bp/agent-graph--install-pi-extension)
               (lambda ()
                 (push 'install operations)
                 "/temporary/not-the-user-pi/agent-graph-pi.ts"))
              ((symbol-function 'bp/agent-graph-start)
               (lambda ()
                 (push 'start operations)
                 'fixture-process)))
      (should (eq (bp/agent-graph-install) 'fixture-process))
      (should (equal (nreverse operations) '(install start))))))

(ert-deftest bp/agent-graph-real-node-server-port-zero-round-trip ()
  "Run the actual GraphServer against temporary storage on an OS-selected port."
  (let ((node (executable-find "node")))
    (skip-unless node)
    (bp/agent-graph-test--with-temp-directory
      (let* ((instance-id "emacs-integration")
             (event-directory (expand-file-name instance-id
                                                (expand-file-name "outbox/" directory)))
             (bp/agent-graph-node-executable node)
             (bp/agent-graph-port 0)
             (bp/agent-graph-db-file (expand-file-name "graph.sqlite" directory))
             (bp/agent-graph-outbox-root (expand-file-name "outbox/" directory))
             (bp/agent-graph-transport-file
              (expand-file-name "nested/transport.json" directory))
             (bp/agent-graph-startup-timeout 8.0)
             (bp/agent-graph-request-timeout 3.0)
             process)
        (bp/agent-graph-test--write-json
         (expand-file-name "events.jsonl" event-directory)
         ;; The server reads JSONL, not a JSON array.  Replace the helper's
         ;; final newline with exactly one complete envelope below.
         `((schema_version . 1)
           (event_id . "emacs-integration-event")
           (agent_instance_id . ,instance-id)
           (source_seq . 1)
           (occurred_at . ,(format-time-string "%Y-%m-%dT%H:%M:%SZ" nil t))
           (kind . "agent_inferred")
           (payload . ((root_trace_id . ,instance-id)
                       (agent_instance_id . ,instance-id)
                       (role . "test")
                       (runtime_type . "test")
                       (label . "Emacs isolated integration")
                       (terminal_id . "emacs-integration-terminal")))))
        (unwind-protect
            (progn
              (setq process (bp/agent-graph-start))
              (let* ((transport (bp/agent-graph--await-transport process))
                     (text (bp/agent-graph-current-text transport)))
                (should (process-live-p process))
                (should (process-get process 'bp/agent-graph-owned))
                (should (eq (alist-get 'reused
                                       (process-get process 'bp/agent-graph-startup))
                            :json-false))
                (should (string-match-p
                         "\\`http://127\\.0\\.0\\.1:[1-9][0-9]*/graph\\?token=[0-9a-f]\\{64\\}\\'"
                         (alist-get 'view_url transport)))
                (should (eq (alist-get 'code_current
                                       (bp/agent-graph--request "/graph/health" transport))
                            t))
                (should-not (bp/agent-graph--stale-p transport))
                (should (string-match-p "Agent graph" text))
                (should (string-match-p "Emacs isolated integration" text))
                (should (string-match-p instance-id text))))
          ;; This is the only shutdown path: the exact returned, owned handle.
          (bp/agent-graph-stop))
        (should-not (process-live-p process))))))

;;; agent-graph-lifecycle-test.el ends here
