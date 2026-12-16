;;; agent-graph.el --- Agent graph viewer lifecycle and control journal  -*- lexical-binding: t; -*-

;; This file deliberately uses lexical binding.  Load it normally (for example
;; with `load-file'); do not evaluate its forms from the dynamically-bound
;; agent-sessions integration with `lexical-binding' nil.

;;; Commentary:

;; The agent graph is drawn by a native program, `agent-graph/', which reads
;; the agents' outbox journals directly: there is no collector, port or
;; database.  `bp/agent-graph-view' opens its window as a child of this Emacs,
;; which is the only process ever stopped here; `bp/agent-graph-current-text'
;; asks the same program for a text summary.  `bp/agent-graph-build' compiles
;; it with cargo.  Requiring this file has no side effects.

;;; Code:

(require 'cl-lib)
(require 'json)
(require 'seq)
(require 'subr-x)

(defgroup agent-graph nil
  "Recording and viewing of agent graph events."
  :group 'tools)

(defconst bp/agent-graph--dir
  (if (boundp 'bp/agent-sessions--dir)
      bp/agent-sessions--dir
    (file-name-directory (or load-file-name buffer-file-name default-directory)))
  "Directory containing the agent graph program and Pi extension.")

(defconst bp/agent-graph--crate (expand-file-name "agent-graph" bp/agent-graph--dir)
  "Cargo package of the agent graph viewer.")

(defcustom bp/agent-graph-executable
  (expand-file-name (concat "target/release/agent-graph"
                            (if (memq system-type '(windows-nt ms-dos)) ".exe" ""))
                    bp/agent-graph--crate)
  "The agent graph program, as `bp/agent-graph-build' produces it."
  :type 'file
  :group 'agent-graph)

(defcustom bp/agent-graph-outbox-root
  (expand-file-name "~/.pi/agent/graph-outbox")
  "Root directory containing agents' durable graph event outboxes."
  :type 'directory
  :group 'agent-graph)

(defcustom bp/agent-graph-pi-extension-file
  (expand-file-name "~/.pi/agent/extensions/agent-graph-pi.ts")
  "Destination of the installed agent graph Pi extension."
  :type 'file
  :group 'agent-graph)

(defvar bp/agent-graph--window nil
  "The graph window this Emacs started, if any.
Not `bp/agent-graph--process': the old Node collector's code used that
name, and an Emacs that still has it loaded must not mistake the
collector for the window.")

(defconst bp/agent-graph--diagnostic-buffer-name "*agent-graph diagnostics*")

(defun bp/agent-graph--diagnostics ()
  "Return the diagnostic buffer used for viewer output and lifecycle notes."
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

(defun bp/agent-graph--executable ()
  "Return the agent graph program, or signal how to build it."
  (let ((program (expand-file-name bp/agent-graph-executable)))
    (unless (file-executable-p program)
      (user-error "Agent graph program not built: run M-x bp/agent-graph-build"))
    program))

;;;###autoload
(defun bp/agent-graph-build ()
  "Compile the agent graph program with cargo, in a compilation buffer."
  (interactive)
  (unless (executable-find "cargo")
    (user-error "Building the agent graph needs cargo (https://rustup.rs)"))
  (let ((default-directory (file-name-as-directory bp/agent-graph--crate)))
    (compile "cargo build --release")))

(defun bp/agent-graph--live-p ()
  "Return the graph window process when it is still running."
  (and (process-live-p bp/agent-graph--window) bp/agent-graph--window))

(defun bp/agent-graph--outdated-p (process)
  "Return non-nil when the program on disk is newer than PROCESS's."
  (let ((built (file-attribute-modification-time
                (file-attributes (expand-file-name bp/agent-graph-executable)))))
    (and built (time-less-p (process-get process 'bp/agent-graph-built) built))))

(defun bp/agent-graph--start ()
  "Start the graph window as a child of this Emacs and return its process.
The window takes commands on its stdin and closes when stdin does, so it
never outlives this Emacs."
  (let* ((program (bp/agent-graph--executable))
         (process (make-process
                   :name "agent-graph"
                   :command (list program "--emacs" "--outbox"
                                  (expand-file-name bp/agent-graph-outbox-root))
                   :buffer (bp/agent-graph--diagnostics)
                   :connection-type 'pipe
                   :noquery t
                   :sentinel (lambda (process event)
                               (bp/agent-graph--diagnose "Graph window %s: %s"
                                                         (process-name process) event)))))
    (process-put process 'bp/agent-graph-built
                 (file-attribute-modification-time (file-attributes program)))
    (setq bp/agent-graph--window process)))

;;;###autoload
(defun bp/agent-graph-view ()
  "Show the agent graph window, starting it when it is not running.
A window running an older build than the one on disk is closed and started
again from the new build."
  (interactive)
  (let ((process (bp/agent-graph--live-p)))
    (when (and process (bp/agent-graph--outdated-p process))
      (bp/agent-graph-stop)
      (setq process nil))
    (if process
        (process-send-string process "raise\n")
      (setq process (bp/agent-graph--start)))
    process))

;;;###autoload
(defun bp/agent-graph-stop ()
  "Close the graph window this Emacs started.  Return non-nil if one was open."
  (interactive)
  (let ((process (bp/agent-graph--live-p)))
    (setq bp/agent-graph--window nil)
    (when process
      ;; Closing stdin is the window's quit command.
      (process-send-eof process)
      t)))

;;;###autoload
(defun bp/agent-graph-current-text (&optional at)
  "Return a text summary of the agent graph, as of AT when non-nil.
AT is a time string the program accepts, such as 2026-12-15T09:30:00Z."
  (with-temp-buffer
    (let ((status (apply #'call-process (bp/agent-graph--executable) nil
                         (list t nil) nil
                         "--text" "--outbox" (expand-file-name bp/agent-graph-outbox-root)
                         (and at (list "--at" at)))))
      (unless (equal status 0)
        (error "Agent graph text failed (%s): %s" status (buffer-string)))
      (buffer-string))))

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
  "Install the bundled Pi extension, so Pi agents journal graph events.
This command is explicit; loading `agent-graph' never installs anything.
Return the installed file."
  (interactive)
  (prog1 (bp/agent-graph--install-pi-extension)
    (when (called-interactively-p 'interactive)
      (message "Agent graph Pi extension installed"))))

;;;; Emacs control-plane journal

;; Emacs observes launches, terminals and mail that no agent can report about
;; itself, but it must never write into an agent's journal: that journal has
;; exactly one writer, the agent's own producer, and a second writer would
;; reuse its `source_seq' (a conflict the collector quarantines, hiding both).
;; Emacs therefore owns one journal of its own per running Emacs process.  Its
;; events name the agent they are *about* in `subject_instance_id'; replay
;; applies them to that agent while keeping `emacs-control' as provenance.
;; Every append happens on Emacs's single thread, which is the sequencer.

(defconst bp/agent-graph--control-prefix "emacs-control-"
  "Instance id prefix reserved for Emacs control-plane journals.")

(defvar bp/agent-graph--control-id nil
  "This Emacs process's control journal id, computed once.")

(defvar bp/agent-graph--control-sequences (make-hash-table :test 'equal)
  "Last `source_seq' appended per control journal file.")

(defconst bp/agent-graph--id-regexp "\\`[A-Za-z0-9][A-Za-z0-9_.-]\\{0,127\\}\\'")

(defun bp/agent-graph--control-id ()
  "Return this Emacs's control journal id: pid plus process start time.
The start time keeps a reused pid from appending to a dead Emacs's journal."
  (or bp/agent-graph--control-id
      (setq bp/agent-graph--control-id
            (let ((start (alist-get 'start (process-attributes (emacs-pid)))))
              (format "%s%d-%s" bp/agent-graph--control-prefix (emacs-pid)
                      (if start (format-time-string "%s" start) "0"))))))

(defun bp/agent-graph--uuid ()
  "Return a random RFC 4122 version 4 UUID string."
  (let ((h (secure-hash 'sha256 (format "%S %S %S %S" (random) (random)
                                        (float-time) (emacs-pid)))))
    (format "%s-%s-4%s-%s%s-%s" (substring h 0 8) (substring h 8 12)
            (substring h 13 16) (nth (random 4) '("8" "9" "a" "b"))
            (substring h 17 20) (substring h 20 32))))

(defun bp/agent-graph--bounded (value &optional limit)
  "Return VALUE as a string of at most LIMIT (200) characters, or nil."
  (when (and value (not (and (stringp value) (string-empty-p value))))
    (let ((string (if (stringp value) value (format "%s" value))))
      (substring string 0 (min (length string) (or limit 200))))))

(defun bp/agent-graph--journal-max-sequence (file)
  "Return the highest `source_seq' in FILE, or 0."
  (if (not (file-exists-p file))
      0
    (with-temp-buffer
      (insert-file-contents file)
      (let ((highest 0))
        (while (re-search-forward "\"source_seq\":\\([0-9]+\\)" nil t)
          (setq highest (max highest (string-to-number (match-string 1)))))
        highest))))

(defun bp/agent-graph--compact (alist)
  "Drop ALIST entries whose value is nil; `json-serialize' reads nil as {}."
  (seq-filter #'cdr alist))

(defun bp/agent-graph--control-record (kind payload)
  "Durably append KIND with PAYLOAD (an alist) to the control journal.
Return the event alist, or nil after recording a diagnostic.  Telemetry
failure never fails the operation being observed."
  (condition-case failure
      (let* ((id (bp/agent-graph--control-id))
             (directory (expand-file-name id bp/agent-graph-outbox-root))
             (file (expand-file-name "events.jsonl" directory))
             (sequence (1+ (or (gethash file bp/agent-graph--control-sequences)
                               (bp/agent-graph--journal-max-sequence file))))
             (event `((schema_version . 1)
                      (event_id . ,(bp/agent-graph--uuid))
                      (agent_instance_id . ,id)
                      (source_seq . ,sequence)
                      (occurred_at . ,(format-time-string "%FT%T.%3NZ" nil t))
                      (kind . ,kind)
                      (payload . ,(bp/agent-graph--compact
                                   (cons '(source . "emacs-control") payload))))))
        ;; Private from creation: the directory and journal are the owner's.
        (with-file-modes #o700 (make-directory directory t))
        (set-file-modes directory #o700)
        (with-temp-buffer
          (insert (json-serialize event) "\n")
          (let ((write-region-inhibit-fsync nil)
                (create-lockfiles nil)
                (coding-system-for-write 'utf-8-unix))
            (with-file-modes #o600
              (write-region nil nil file t 'silent))))
        (puthash file sequence bp/agent-graph--control-sequences)
        event)
    (error
     (bp/agent-graph--diagnose "Control journal %s append failed: %s\n"
                               kind (error-message-string failure))
     nil)))

(defun bp/agent-graph--find-start (file instance-id subject)
  "Return the payload of INSTANCE-ID's start record in journal FILE, or nil.
SUBJECT non-nil matches a control-plane record about INSTANCE-ID; otherwise
only the agent's own record counts."
  (when (file-readable-p file)
    (with-temp-buffer
      (insert-file-contents file)
      (catch 'found
        (while (re-search-forward "\"kind\":\"agent_\\(?:started\\|resumed\\)\"" nil t)
          (let* ((event (ignore-errors
                          (json-parse-string
                           (buffer-substring-no-properties
                            (line-beginning-position) (line-end-position))
                           :object-type 'alist)))
                 (payload (alist-get 'payload event)))
            (when (if subject
                      (equal (alist-get 'subject_instance_id payload) instance-id)
                    (equal (alist-get 'agent_instance_id event) instance-id))
              (throw 'found payload))))
        nil))))

(defun bp/agent-graph--parent-start (parent-id)
  "Return the start record payload proving PARENT-ID exists, or nil.
Evidence is the agent's own journal (Pi) or this Emacs's observation of its
first hook (Claude, Codex).  The caller's claim alone is not evidence, and
nothing is inferred when the record is missing."
  (when (and (stringp parent-id)
             (string-match-p bp/agent-graph--id-regexp parent-id)
             (not (string-prefix-p bp/agent-graph--control-prefix parent-id)))
    (or (bp/agent-graph--find-start
         (expand-file-name "events.jsonl"
                           (expand-file-name parent-id bp/agent-graph-outbox-root))
         parent-id nil)
        (bp/agent-graph--find-start
         (expand-file-name "events.jsonl"
                           (expand-file-name (bp/agent-graph--control-id)
                                             bp/agent-graph-outbox-root))
         parent-id t))))

;;;; Worker and mail observations

(defvar bp/agent-sessions--extra-terminal-env)
(defvar bp/agent-session-id)
(defvar bp/agent-session-id->buffer)

(defvar-local bp/agent-graph--worker-identity nil
  "The exact prepared identity for an Orca worker in this terminal buffer.")
(defvar-local bp/agent-graph--worker-terminal-noted nil
  "Non-nil after this worker's terminal lifecycle event was attempted.")
(defvar-local bp/agent-graph--worker-started nil
  "Non-nil once a non-Pi worker's own hook proved its agent started.")
(defvar-local bp/agent-graph--worker-process nil
  "The terminal process watched for this worker.
Kept because `get-buffer-process' may no longer return it while the buffer
is being killed (ghostel), and its sentinel must then know the end is noted.")

(defun bp/agent-graph--terminal-conversation (terminal-id)
  "Return the graph instance of the Claude or Codex conversation in TERMINAL-ID.
Only a conversation whose own hook has already fired counts, since that hook is
what put its start record, naming TERMINAL-ID, in the control journal.  Pi is
left out: its producer's id reaches `emacs-agent' through the environment, and
a Pi without a producer has no start record at all."
  (when-let* ((buffer (and (stringp terminal-id)
                           (gethash terminal-id bp/agent-session-id->buffer)))
              ((buffer-live-p buffer)))
    (with-current-buffer buffer
      (let ((identity bp/agent-graph--worker-identity))
        (and identity bp/agent-graph--worker-started
             (member (plist-get identity :agent_type) '("claude" "codex"))
             (plist-get identity :child_instance_id))))))

(defun bp/agent-graph--prepare-worker
    (terminal-id agent-type worktree title &optional graph-parent)
  "Journal an Orca worker's identity before its terminal exists.
GRAPH-PARENT is the spawning agent's own AGENT_GRAPH_INSTANCE_ID, when the
caller has one.  Without it, the Claude or Codex conversation running in the
spawning terminal TERMINAL-ID stands in: Emacs gave it its graph id, so only
Emacs can name it (see `bp/agent-graph--terminal-conversation').  Either way
the parent must have a start record in its own journal (or, for Claude and
Codex, in this Emacs's observation of its first hook) whose terminal is
TERMINAL-ID.  Otherwise preparation is refused (nil, with a diagnostic) and the
worker starts with no graph identity, never with a substitute parent.  With
no parent the worker is its own root, and the coordinator TERMINAL-ID is kept
only as a reference that replay may show as inferred ancestry."
  (condition-case failure
      (let* ((explicit (or (and (stringp graph-parent)
                                (not (string-empty-p graph-parent))
                                graph-parent)
                           (bp/agent-graph--terminal-conversation terminal-id)))
             (start (and explicit (bp/agent-graph--parent-start explicit)))
             (parent-terminal (alist-get 'terminal_id start))
             (parent-root (and start (or (alist-get 'root_trace_id start) explicit)))
             (refusal
              (cond ((and explicit (not start)) "has no start record")
                    ;; An id inherited from some other agent's environment
                    ;; must not become this coordinator's identity.
                    ((and parent-terminal (not (equal parent-terminal terminal-id)))
                     "belongs to a different terminal"))))
        (if refusal
            (progn
              (bp/agent-graph--diagnose
               "Worker graph preparation refused: parent %s %s\n"
               (bp/agent-graph--bounded explicit 128) refusal)
              nil)
          (let* ((type (format "%s" agent-type))
                 (spawn-id (bp/agent-graph--uuid))
                 (child-id (bp/agent-graph--uuid))
                 (root (or parent-root child-id))
                 (label (or (bp/agent-graph--bounded title) (format "%s worker" type)))
                 (directory (expand-file-name worktree))
                 (common `((spawn_id . ,spawn-id) (child_instance_id . ,child-id)
                           (root_trace_id . ,root) (spawner . "emacs-agent")
                           (spawn_tool_call_id . "emacs-agent-spawn")
                           (runtime_type . ,type) (label . ,label)
                           (cwd . ,directory)))
                 (requested
                  (if explicit
                      (bp/agent-graph--control-record
                       "spawn_requested"
                       `((subject_instance_id . ,explicit)
                         (parent_instance_id . ,explicit) ,@common))
                    (bp/agent-graph--control-record
                     "spawn_requested"
                     `((parent_ref . ((kind . "terminal")
                                      (key . ,(bp/agent-graph--bounded terminal-id 128))))
                       ,@common)))))
            (when requested
              (when explicit
                (bp/agent-graph--control-record
                 "spawn_role" `((subject_instance_id . ,explicit)
                                (parent_instance_id . ,explicit)
                                (relation . "child") ,@common)))
              (list :spawn_id spawn-id :child_instance_id child-id
                    :parent_instance_id explicit :root_trace_id root
                    :agent_type type :worktree directory :title label
                    :environment
                    (list (concat "AGENT_GRAPH_ASSIGNED_BY_SPAWNER=" spawn-id)
                          (concat "AGENT_GRAPH_ROOT_TRACE_ID=" root)
                          (concat "AGENT_GRAPH_INSTANCE_ID=" child-id)
                          (concat "AGENT_GRAPH_PARENT_INSTANCE_ID=" (or explicit ""))
                          (concat "AGENT_GRAPH_SPAWN_ID=" spawn-id)
                          "AGENT_GRAPH_SPAWN_TOOL_CALL_ID=emacs-agent-spawn"
                          (concat "AGENT_GRAPH_TASK_LABEL=" label)
                          "AGENT_GRAPH_OWNER_PID="))))))
    (error
     (bp/agent-graph--diagnose "Worker graph preparation failed: %s\n"
                               (error-message-string failure))
     nil)))

(defun bp/agent-graph--worker-environment (prepared)
  "Return PREPARED's terminal environment strings."
  (plist-get prepared :environment))

(defun bp/agent-graph--worker-subject (prepared)
  "Return the common payload naming PREPARED's spawn, about its parent."
  `((subject_instance_id . ,(plist-get prepared :parent_instance_id))
    (parent_instance_id . ,(plist-get prepared :parent_instance_id))
    (root_trace_id . ,(plist-get prepared :root_trace_id))
    (spawn_id . ,(plist-get prepared :spawn_id))
    (child_instance_id . ,(plist-get prepared :child_instance_id))))

(defun bp/agent-graph--worker-child (prepared)
  "Return the common payload for an observation about PREPARED's child."
  `((subject_instance_id . ,(plist-get prepared :child_instance_id))
    (parent_instance_id . ,(plist-get prepared :parent_instance_id))
    (root_trace_id . ,(plist-get prepared :root_trace_id))
    (spawn_id . ,(plist-get prepared :spawn_id))))

(defun bp/agent-graph--note-worker-launch (prepared terminal-id &optional failure)
  "Record that PREPARED's terminal TERMINAL-ID was created, or its FAILURE.
This is a launch attempt only.  The child is started when its own agent says
so: a Pi child through its producer, Claude and Codex through their first hook."
  (when prepared
    (bp/agent-graph--control-record
     (if failure "spawn_finished" "spawn_attempted")
     (append (bp/agent-graph--worker-subject prepared)
             (if failure
                 `((exit_code . 1) (error . ,(bp/agent-graph--bounded failure 200)))
               `((terminal_id . ,terminal-id)))))))

(defvar bp/agent-session-title-override)
(defvar bp/agent-session-title)

(defun bp/agent-graph--adopt-session (agent-type agent-session-id)
  "Return a fresh identity for an unprepared conversation in this buffer.
A Claude or Codex conversation that no Orca spawn prepared (one typed into a
terminal, or one older than the graph) is still an agent the user runs, so its
own hook is evidence enough that it exists.  It claims no parent: a terminal
proves no spawn, and ancestry is never guessed."
  (let ((id (bp/agent-graph--uuid)))
    (list :child_instance_id id :root_trace_id id :parent_instance_id nil
          :agent_type (format "%s" agent-type)
          :title (bp/agent-graph--bounded
                  (or bp/agent-session-title-override bp/agent-session-title
                      (buffer-name))
                  200)
          :worktree (expand-file-name default-directory)
          :session_id agent-session-id :adopted t)))

(defun bp/agent-graph--adopt-if-needed (agent-type event-name agent-session-id)
  "Give this buffer's conversation AGENT-SESSION-ID a graph identity if needed.
An adopted identity belongs to one conversation: a hook from a new one in the
same terminal (Claude's /clear) ends the old invocation and adopts the new."
  (let ((prepared bp/agent-graph--worker-identity)
        (type (format "%s" agent-type)))
    (when (and (member type '("claude" "codex"))
               (stringp agent-session-id) (not (string-empty-p agent-session-id))
               (not (equal event-name "SessionEnd"))
               (or (null prepared)
                   (and (plist-get prepared :adopted)
                        (not (equal (plist-get prepared :session_id)
                                    agent-session-id)))))
      (when (and prepared bp/agent-graph--worker-started)
        (bp/agent-graph--end-subagents "conversation_replaced")
        (bp/agent-graph--control-record
         "invocation_ended"
         (append (bp/agent-graph--worker-child prepared)
                 '((reason . "conversation_replaced") (evidence . "agent_hook")))))
      (bp/agent-graph--register-worker-1
       (current-buffer) (bp/agent-graph--adopt-session type agent-session-id)))))

(defconst bp/agent-graph--wait-command-regexp
  (concat "\\(?:\\`\\|&&\\|||\\|[;|\n]\\)[ \t\n]*"
          "\\(?:[A-Za-z_][A-Za-z0-9_]*=[^ \t\n]+[ \t\n]+\\)*"
          "\\(?:command[ \t\n]+\\)?\\(?:[^ \t\n]*/\\)?emacs-agent[ \t\n]+"
          "\\(wait\\|send-and-wait\\)\\(?:[ \t\n]\\|\\'\\)")
  "Match an `emacs-agent' wait in command position, as the Pi producer does.
Group 1 is the operation.  Only the operation is kept, never the command.")

(defvar-local bp/agent-graph--tool-waits nil
  "Hash of tool call id to `started' or `ended' for this terminal's waits.
Hooks arrive unordered, so a wait's end can be handled before its start.")

(defun bp/agent-graph--wait-operation (payload)
  "Return the `emacs-agent' wait operation a tool hook PAYLOAD runs, or nil."
  (let* ((input (and (hash-table-p payload)
                     (equal (gethash "tool_name" payload) "Bash")
                     (gethash "tool_input" payload)))
         (command (and (hash-table-p input) (gethash "command" input))))
    (and (stringp command)
         (string-match bp/agent-graph--wait-command-regexp command)
         (match-string 1 command))))

(defun bp/agent-graph--tool-hook (subject event-name payload)
  "Record a supervision wait from a PreToolUse or PostToolUse PAYLOAD.
SUBJECT is the payload for the waiting agent, from `--worker-child'.  The
wait is keyed by the tool call id, which both hooks carry.  An end handled
before its start keeps the edge `returned': the late start is dropped rather
than reopening a wait that is already over."
  (when-let* (((member event-name '("PreToolUse" "PostToolUse")))
              (operation (bp/agent-graph--wait-operation payload))
              (call-id (bp/agent-graph--bounded (gethash "tool_use_id" payload) 128)))
    (let* ((waits (or bp/agent-graph--tool-waits
                      (setq-local bp/agent-graph--tool-waits
                                  (make-hash-table :test 'equal))))
           (seen (gethash call-id waits))
           (start (equal event-name "PreToolUse"))
           ;; Each call id is recorded at most once per direction; its entry
           ;; goes when the second hook has been handled, in either order.
           (record (pcase (list start seen)
                     (`(t nil) (puthash call-id 'started waits) t)
                     (`(nil nil) (puthash call-id 'ended waits) t)
                     (`(nil started) (remhash call-id waits) t)
                     (`(t ended) (remhash call-id waits) nil))))
      (when record
        (bp/agent-graph--control-record
         (if start "wait_started" "wait_ended")
         (append subject
                 `((wait_id . ,call-id)
                   (target . ((command . "emacs-agent") (operation . ,operation)))
                   (evidence . "agent_hook"))))))))

(defvar-local bp/agent-graph--subagents nil
  "Hash of a native subagent's own id to its graph identity, for this terminal.
Each value is a plist with :child_instance_id and, once over, :ended.")

(defun bp/agent-graph--subagent (prepared agent-type payload)
  "Return the subject payload for the native subagent PAYLOAD comes from.
Return nil for the conversation's own hooks.  Claude and Codex both name the
subagent in `agent_id' on its hooks, Claude also on SubagentStart and
SubagentStop.  The first hook seen from it is the evidence that the
conversation PREPARED started it, so that hook records the spawn and the
start.  Codex reports no start or stop of its own, so a subagent there appears
at its first tool call.  The node gets no terminal or session id: both belong
to the conversation, and replay resolves them to whoever claims them."
  (when-let* ((agent-id (and (hash-table-p payload)
                             (bp/agent-graph--bounded (gethash "agent_id" payload) 128))))
    (let* ((table (or bp/agent-graph--subagents
                      (setq-local bp/agent-graph--subagents
                                  (make-hash-table :test 'equal))))
           (known (gethash agent-id table)))
      (unless known
        (let* ((parent (plist-get prepared :child_instance_id))
               (root (or (plist-get prepared :root_trace_id) parent))
               (child (bp/agent-graph--uuid))
               (type (format "%s" agent-type))
               (label (bp/agent-graph--bounded
                       (format "%s subagent"
                               (or (bp/agent-graph--bounded
                                    (gethash "agent_type" payload) 80)
                                   type))))
               (common `((subject_instance_id . ,parent)
                         (parent_instance_id . ,parent)
                         (root_trace_id . ,root)
                         (spawn_id . ,(concat "native-" agent-id))
                         (child_instance_id . ,child)
                         (spawner . ,(concat type "-subagent"))
                         (runtime_type . ,type) (label . ,label)
                         (cwd . ,(plist-get prepared :worktree)))))
          (setq known (list :child_instance_id child))
          (puthash agent-id known table)
          (bp/agent-graph--control-record "spawn_requested" common)
          (bp/agent-graph--control-record
           "spawn_role" (cons '(relation . "child") common))
          (bp/agent-graph--control-record
           "agent_started"
           `((subject_instance_id . ,child) (parent_instance_id . ,parent)
             (root_trace_id . ,root) (spawn_id . ,(concat "native-" agent-id))
             (runtime_type . ,type) (role . "subagent") (label . ,label)
             (native_agent_id . ,agent-id)
             (cwd . ,(plist-get prepared :worktree))
             (evidence . "agent_hook")))))
      (unless (plist-get known :ended)
        `((subject_instance_id . ,(plist-get known :child_instance_id))
          (parent_instance_id . ,(plist-get prepared :child_instance_id))
          (root_trace_id . ,(or (plist-get prepared :root_trace_id)
                                (plist-get prepared :child_instance_id))))))))

(defun bp/agent-graph--end-subagent (agent-id kind reason)
  "Record KIND (an end) with REASON for native subagent AGENT-ID, once."
  (when-let* ((table bp/agent-graph--subagents)
              (known (gethash agent-id table))
              ((not (plist-get known :ended))))
    (puthash agent-id (plist-put known :ended t) table)
    (bp/agent-graph--control-record
     kind `((subject_instance_id . ,(plist-get known :child_instance_id))
            (reason . ,reason) (evidence . "agent_hook")))))

(defun bp/agent-graph--end-subagents (reason)
  "Mark this terminal's unfinished native subagents unknown, for REASON.
Their conversation is gone, so they are too, but nothing reported their end."
  (when bp/agent-graph--subagents
    (dolist (agent-id (hash-table-keys bp/agent-graph--subagents))
      (bp/agent-graph--end-subagent agent-id "invocation_unknown" reason))
    (setq-local bp/agent-graph--subagents nil)))

(defun bp/agent-graph-worker-hook
    (buffer agent-type event-name agent-session-id &optional payload)
  "Record what a Claude or Codex agent's own hook in BUFFER proves.
Its first hook of any AGENT-TYPE EVENT-NAME but SessionEnd is the evidence
that the prepared child, or an adopted conversation, started; a SessionEnd
after that, that it ended.  A started agent's tool hooks, in the parsed
PAYLOAD, also show when it waits on `emacs-agent', and its hooks name the
native subagents it starts (see `bp/agent-graph--subagent').  Turn events are not
mapped: hooks arrive unordered, and replaying them as status would invent
sequences that never happened.  A Pi agent's producer owns its own journal,
so this records nothing for it."
  (condition-case failure
      (when (buffer-live-p buffer)
        (with-current-buffer buffer
          (bp/agent-graph--adopt-if-needed agent-type event-name agent-session-id)
          (when-let ((prepared bp/agent-graph--worker-identity))
            (unless (equal (plist-get prepared :agent_type) "pi")
              (cond
               ((and (not bp/agent-graph--worker-started)
                     (not (equal event-name "SessionEnd")))
                (when (bp/agent-graph--control-record
                       "agent_started"
                       (append (bp/agent-graph--worker-child prepared)
                               `((runtime_type . ,(format "%s" (or agent-type
                                                                  (plist-get prepared :agent_type))))
                                 (role . ,(if (plist-get prepared :adopted)
                                              "session" "worker"))
                                 (label . ,(plist-get prepared :title))
                                 (terminal_id . ,bp/agent-session-id)
                                 (session_id . ,(bp/agent-graph--bounded agent-session-id 128))
                                 (cwd . ,(plist-get prepared :worktree))
                                 (evidence . "agent_hook"))))
                  (setq-local bp/agent-graph--worker-started t)))
               ((and bp/agent-graph--worker-started (equal event-name "SessionEnd")
                     ;; An adopted identity ends only with its own conversation.
                     (or (not (plist-get prepared :adopted))
                         (equal (plist-get prepared :session_id) agent-session-id)))
                (bp/agent-graph--end-subagents "conversation_ended")
                (bp/agent-graph--control-record
                 "invocation_ended"
                 (append (bp/agent-graph--worker-child prepared)
                         '((reason . "agent_session_end") (evidence . "agent_hook"))))))
              (when bp/agent-graph--worker-started
                (let* ((agent-id (and (hash-table-p payload)
                                      (bp/agent-graph--bounded
                                       (gethash "agent_id" payload) 128)))
                       ;; A hook from a finished subagent has no subject: it
                       ;; must not be taken for the conversation's own.
                       (subject (if agent-id
                                    (bp/agent-graph--subagent prepared agent-type payload)
                                  (bp/agent-graph--worker-child prepared))))
                  (when subject
                    (bp/agent-graph--tool-hook subject event-name payload))
                  (when (and agent-id (equal event-name "SubagentStop"))
                    (bp/agent-graph--end-subagent
                     agent-id "invocation_ended" "subagent_stop"))))))))
    (error
     (bp/agent-graph--diagnose "Worker hook metadata failed: %s\n"
                               (error-message-string failure)))))

(defun bp/agent-graph--worker-process-reason (process)
  "Return the terminal-death reason for PROCESS, or nil while it is alive."
  (pcase (process-status process)
    ('exit "terminal_process_exited")
    ('signal "terminal_process_signaled")
    ('closed "terminal_process_closed")
    ('failed "terminal_process_failed")
    (_ nil)))

(defun bp/agent-graph--record-worker-process (process)
  "Record terminal death for PROCESS once, retaining its prepared identity."
  (when-let ((reason (bp/agent-graph--worker-process-reason process))
             (prepared (process-get process 'bp/agent-graph-worker))
             (terminal-id (process-get process 'bp/agent-graph-worker-terminal)))
    (let ((buffer (process-get process 'bp/agent-graph-worker-buffer)))
      (unless (or (process-get process 'bp/agent-graph-worker-ended)
                  (and (buffer-live-p buffer)
                       (buffer-local-value 'bp/agent-graph--worker-terminal-noted
                                           buffer)))
        (process-put process 'bp/agent-graph-worker-ended t)
        (when (buffer-live-p buffer)
          (with-current-buffer buffer
            (setq-local bp/agent-graph--worker-terminal-noted t)))
        (bp/agent-graph--note-worker-terminal
         prepared terminal-id reason)))))

(defun bp/agent-graph--worker-process-sentinel (process event)
  "Observe PROCESS's terminal EVENT, then run its original sentinel."
  (unwind-protect
      (condition-case failure
          (bp/agent-graph--record-worker-process process)
        (error
         (bp/agent-graph--diagnose "Worker process metadata failed: %s\n"
                                   (error-message-string failure))))
    (when-let ((original (process-get process
                                      'bp/agent-graph-worker-original-sentinel)))
      (funcall original process event))))

(defun bp/agent-graph--register-worker (buffer prepared)
  "Attach PREPARED to BUFFER and watch its process without affecting the spawn."
  (condition-case failure
      (bp/agent-graph--register-worker-1 buffer prepared)
    (error
     (bp/agent-graph--diagnose "Worker registration metadata failed: %s\n"
                               (error-message-string failure)))))

(defun bp/agent-graph--register-worker-1 (buffer prepared)
  "Attach PREPARED's identity to BUFFER and observe its terminal process.
This never mints an identity: PREPARED comes from a spawn, or from
`bp/agent-graph--adopt-session' once the agent's own hook has fired."
  (when (and (buffer-live-p buffer)
             (plist-get prepared :child_instance_id))
    (with-current-buffer buffer
      (setq-local bp/agent-graph--worker-identity prepared)
      (setq-local bp/agent-graph--worker-terminal-noted nil)
      (setq-local bp/agent-graph--worker-started nil))
    (when-let ((process (get-buffer-process buffer))
               (worker-id (buffer-local-value 'bp/agent-session-id buffer)))
      (process-put process 'bp/agent-graph-worker prepared)
      (process-put process 'bp/agent-graph-worker-terminal worker-id)
      (process-put process 'bp/agent-graph-worker-buffer buffer)
      (with-current-buffer buffer
        (setq-local bp/agent-graph--worker-process process))
      (if (bp/agent-graph--worker-process-reason process)
          (bp/agent-graph--record-worker-process process)
        (unless (process-get process 'bp/agent-graph-worker-sentinel)
          (process-put process 'bp/agent-graph-worker-sentinel t)
          (process-put process 'bp/agent-graph-worker-original-sentinel
                       (process-sentinel process))
          (set-process-sentinel
           process #'bp/agent-graph--worker-process-sentinel))))))

(defun bp/agent-graph--terminal-closed (buffer)
  "Record BUFFER's terminal exit without disrupting its normal cleanup."
  (condition-case failure
      (bp/agent-graph--terminal-closed-1 buffer)
    (error
     (bp/agent-graph--diagnose "Worker cleanup metadata failed: %s\n"
                               (error-message-string failure)))))

(defun bp/agent-graph--terminal-closed-1 (buffer)
  "Record BUFFER's terminal stop or loss without claiming model completion.
A live shell killed with its buffer is an observed stop.  A buffer left behind
by an already-dead shell is unknown process death instead.  ghostel owns its
shell outside the Emacs process handle, so its native pid determines liveness."
  (when (buffer-live-p buffer)
    (with-current-buffer buffer
      (when-let ((prepared bp/agent-graph--worker-identity)
                 (worker-id bp/agent-session-id))
        (unless bp/agent-graph--worker-terminal-noted
          (let* ((process (or (get-buffer-process buffer)
                              bp/agent-graph--worker-process))
                 (live-shell
                  (if (eq major-mode 'ghostel-mode)
                      (when-let ((pid (bound-and-true-p ghostel--pid)))
                        (and (integerp pid) (> pid 0) (process-attributes pid)))
                    (and process (process-live-p process)))))
            (setq-local bp/agent-graph--worker-terminal-noted t)
            (bp/agent-graph--end-subagents "terminal_closed")
            (when process
              (process-put process 'bp/agent-graph-worker-ended t))
            (bp/agent-graph--note-worker-terminal
             prepared worker-id
             (if live-shell "terminal_stopped" "terminal_buffer_closed")
             (and live-shell t))))))))

(defun bp/agent-graph--note-worker-terminal
    (prepared terminal-id reason &optional stopped)
  "Record TERMINAL-ID's lifecycle for PREPARED using REASON.
STOPPED non-nil records an observed stop/kill; otherwise process death remains
explicitly unknown.  Missing prepared identity is deliberately a no-op.  The
observation is Emacs's, so it goes to the control journal, about the child."
  (when (and prepared terminal-id (plist-get prepared :child_instance_id))
    (bp/agent-graph--control-record
     (if stopped "invocation_ended" "invocation_unknown")
     (append (bp/agent-graph--worker-child prepared)
             `((reason . ,reason) (terminal_id . ,terminal-id)
               (evidence . "emacs-terminal"))))))

(defun bp/agent-graph--mail-party (key address)
  "Return a reference for mail KEY (a (KIND ID) list) or terminal ADDRESS.
Replay resolves a session or terminal to the agent holding it at that moment
and marks the endpoint with that evidence; it is not a claimed identity."
  (cond
   ((and (consp key) (car key) (cadr key))
    `((kind . ,(bp/agent-graph--bounded (car key) 40))
      (key . ,(bp/agent-graph--bounded (cadr key) 250))))
   ((and (stringp address) (not (string-empty-p address)))
    `((kind . "terminal") (key . ,(bp/agent-graph--bounded address 250))))))

(defun bp/agent-graph-mail (kind messages &optional terminal-id)
  "Record mail KIND for MESSAGES observed at TERMINAL-ID, without bodies.
Only ids, endpoints, the type and a bounded subject are journaled."
  (when (and (member kind '("mail_sent" "mail_delivered" "mail_read")) messages)
    (dolist (message messages)
      (when-let ((id (plist-get message :id)))
        (bp/agent-graph--control-record
         kind
         `((message_id . ,(bp/agent-graph--bounded id 128))
           (observer_ref . ,(bp/agent-graph--mail-party nil terminal-id))
           (from . ,(bp/agent-graph--mail-party (plist-get message :from-key)
                                                (plist-get message :from)))
           (to . ,(bp/agent-graph--mail-party (plist-get message :to-key)
                                              (plist-get message :to)))
           (message_type . ,(bp/agent-graph--bounded (plist-get message :type) 80))
           (subject . ,(bp/agent-graph--bounded (plist-get message :subject) 160))
           (channel . "emacs-agent")))))))

(defun bp/agent-graph-mail-sent (message)
  "Publish MESSAGE's send transition, omitting its body."
  (bp/agent-graph-mail "mail_sent" (list message) (plist-get message :from)))

(defun bp/agent-graph-mail-delivered (messages)
  "Publish delivery of MESSAGES to their recipient terminal."
  (bp/agent-graph-mail "mail_delivered" messages (plist-get (car messages) :to)))

(defun bp/agent-graph-mail-read (messages terminal-id)
  "Publish the explicit read of MESSAGES by TERMINAL-ID."
  (bp/agent-graph-mail "mail_read" messages terminal-id))

(provide 'agent-graph)
;;; agent-graph.el ends here
