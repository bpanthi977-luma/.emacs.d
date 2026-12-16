;;; agent-graph-operations-test.el --- Graph operation integration tests  -*- lexical-binding: t; -*-

;;; Code:

(require 'ert)
(require 'cl-lib)
(require 'agent-sessions)

(defun bp/agent-graph-operations-test--message (&optional id)
  "Return a mail fixture named ID, with a body that must not reach the graph."
  (list :id (or id "message-1")
        :from "sender" :from-key '("session" "sender-session")
        :from-label "Sender"
        :to "recipient" :to-key '("session" "recipient-session")
        :type "question" :subject "A bounded subject"
        :body "GRAPH-BODY-MARKER-MUST-NOT-BE-RECORDED"
        :files "" :report "" :sent-at 12345 :read nil))

(defun bp/agent-graph-operations-test--prepared ()
  "Return a prepared worker fixture in the helper's JSON alist shape."
  (list :spawn_id "spawn-1"
        :child_instance_id "child-1"
        :parent_instance_id "parent-1"
        :root_trace_id "root-1"
        :agent_type "claude"
        :worktree "/tmp/worker/"
        :title "Fixture worker"
        :environment '("AGENT_GRAPH_INSTANCE_ID=child-1"
                       "AGENT_GRAPH_ROOT_TRACE_ID=root-1")))

(defun bp/agent-graph-operations-test--spawn (prepared live)
  "Spawn with PREPARED metadata and a LIVE or absent terminal, all mocked.
Return an alist of the observable launch and graph interactions."
  (let* ((worktree (make-temp-file "agent-graph-spawn-worktree-" t))
         (brief-dir (make-temp-file "agent-graph-spawn-briefs-" t))
         (bp/agent-orchestration--brief-dir brief-dir)
         (worker (generate-new-buffer " *agent-graph-spawn-worker*"))
         environment events notes launch output prepared-arguments)
    (unwind-protect
        (cl-letf (((symbol-function 'bp/agent-sessions--session-for-id)
                   (lambda (_)
                     (list :agent-session-id "parent-session")))
                  ((symbol-function 'bp/agent-orchestration--ensure-trusted)
                   #'ignore)
                  ((symbol-function 'bp/agent-session--repo-info)
                   (lambda (_) (list :worktree "fixture")))
                  ((symbol-function 'bp/agent-graph--prepare-worker)
                   (lambda (coordinator type directory title &optional parent)
                     (push 'prepare events)
                     (setq prepared-arguments
                           (list coordinator type directory title parent))
                     prepared))
                  ((symbol-function 'bp/agent-sessions--create-terminal)
                   (lambda (&rest _)
                     (push 'create events)
                     (setq environment bp/agent-sessions--extra-terminal-env)
                     (when live
                       (with-current-buffer worker
                         (setq-local bp/agent-session-id "worker-terminal"))
                       worker)))
                  ((symbol-function 'bp/agent-graph--note-worker-launch)
                   (lambda (metadata terminal &optional failure)
                     (push 'note events)
                     (push (list metadata terminal failure) notes)))
                  ((symbol-function 'bp/agent-orchestration--mark-worker)
                   #'ignore)
                  ((symbol-function 'bp/agent-sessions--terminal-send)
                   (lambda (_ text)
                     (push 'launch events)
                     (setq launch text)))
                  ((symbol-function 'bp/agent-sessions--refresh-if-visible)
                   #'ignore))
          (setq output
                (bp/agent-orchestration-spawn
                 "coordinator" "claude" worktree "Do the thing"
                 "Fixture worker" "" nil "graph-parent-1"))
          (list :output output :environment environment
                :events (nreverse events) :notes (nreverse notes)
                :launch launch :worktree worktree
                :prepared-arguments prepared-arguments))
      (when (buffer-live-p worker)
        (kill-buffer worker))
      (delete-directory brief-dir t)
      (delete-directory worktree t))))

(defmacro bp/agent-graph-operations-test--with-real-store (&rest body)
  "Run BODY against temporary graph storage, bound as `directory'.
The control journal id and its sequence cache are rebound too, so a test never
appends to the live Emacs's journal."
  (declare (indent 0) (debug t))
  `(let ((directory (make-temp-file "agent-graph-operations-" t))
         (bp/agent-graph-node-executable (executable-find "node"))
         (bp/agent-graph--control-id "emacs-control-test-1")
         (bp/agent-graph--control-sequences (make-hash-table :test 'equal)))
     (skip-unless bp/agent-graph-node-executable)
     (let ((bp/agent-graph-db-file (expand-file-name "graph.db" directory))
           (bp/agent-graph-outbox-root (expand-file-name "outbox/" directory)))
       (unwind-protect
           (progn ,@body)
         (ignore-errors (delete-directory directory t))))))

(defun bp/agent-graph-operations-test--query ()
  "Scan and return the current graph from a fresh Node GraphStore."
  (with-temp-buffer
    (let* ((process-environment (copy-sequence process-environment))
           (source (expand-file-name "agent-graph.mjs" bp/agent-graph--dir))
           (script (format (concat "import {GraphStore} from %S;"
                                   "const s=new GraphStore({file:process.env.AGENT_GRAPH_DB,"
                                   "outboxRoot:process.env.AGENT_GRAPH_OUTBOX_ROOT});"
                                   "const r=s.scan();"
                                   "process.stdout.write(JSON.stringify({...s.query({reconcile:false}),"
                                   "scan_errors:r.errors}));s.close();")
                           source))
           (status nil))
      (setenv "AGENT_GRAPH_DB" (expand-file-name bp/agent-graph-db-file))
      (setenv "AGENT_GRAPH_OUTBOX_ROOT"
              (expand-file-name bp/agent-graph-outbox-root))
      (setq status (call-process bp/agent-graph-node-executable nil t nil
                                 "--input-type=module" "--eval" script))
      (unless (equal status 0)
        (ert-fail (format "Graph query failed (%s): %s" status (buffer-string))))
      (goto-char (point-min))
      (let ((graph (json-parse-buffer :object-type 'alist :array-type 'list
                                      :null-object nil :false-object nil)))
        (should-not (alist-get 'scan_errors graph))
        graph))))

(defun bp/agent-graph-operations-test--journal (instance-id)
  "Return the parsed JSONL events for INSTANCE-ID."
  (let ((file (expand-file-name (concat instance-id "/events.jsonl")
                                bp/agent-graph-outbox-root)))
    (when (file-exists-p file)
      (with-temp-buffer
        (insert-file-contents file)
        (mapcar (lambda (line) (json-parse-string line :object-type 'alist))
                (seq-remove #'string-empty-p
                            (split-string (buffer-string) "\n")))))))

(defun bp/agent-graph-operations-test--kinds (instance-id)
  "Return the event kinds journaled under INSTANCE-ID, in order."
  (mapcar (lambda (event) (alist-get 'kind event))
          (bp/agent-graph-operations-test--journal instance-id)))

(defun bp/agent-graph-operations-test--child (graph prepared)
  "Return PREPARED's node in GRAPH."
  (alist-get (intern (plist-get prepared :child_instance_id))
             (alist-get 'nodes graph)))

(defun bp/agent-graph-operations-test--write-agent (id terminal &rest events)
  "Write a producer journal for agent ID started in TERMINAL, then EVENTS.
Each of EVENTS is (KIND . PAYLOAD-ALIST); this stands in for the agent's own
producer, which alone writes that journal."
  (let* ((directory (expand-file-name id bp/agent-graph-outbox-root))
         (sequence 0)
         (lines
          (mapcar
           (lambda (entry)
             (setq sequence (1+ sequence))
             (json-serialize
              `((schema_version . 1) (event_id . ,(bp/agent-graph--uuid))
                (agent_instance_id . ,id) (source_seq . ,sequence)
                (occurred_at . ,(format-time-string "%FT%T.%3NZ" nil t))
                (kind . ,(car entry))
                (payload . ((agent_instance_id . ,id) ,@(cdr entry))))))
           (cons `("agent_started" (root_trace_id . ,(concat id "-root"))
                   (runtime_type . "pi") (terminal_id . ,terminal))
                 events))))
    (make-directory directory t)
    (with-temp-file (expand-file-name "events.jsonl" directory)
      (insert (mapconcat #'identity lines "\n") "\n"))))

(defmacro bp/agent-graph-operations-test--with-spawn-fixture (&rest body)
  "Run BODY with mocked terminals; `spawn' is bound to a spawning function.
`(funcall spawn TYPE GRAPH-PARENT)' returns (OUTPUT PREPARED BUFFER ENV)."
  (declare (indent 0) (debug t))
  `(let* ((worktree (expand-file-name "worktree/" directory))
          (brief-dir (expand-file-name "briefs/" directory))
          (bp/agent-orchestration--brief-dir brief-dir)
          (original-prepare (symbol-function 'bp/agent-graph--prepare-worker))
          buffers last-prepared last-environment)
     (make-directory worktree)
     (cl-letf (((symbol-function 'bp/agent-sessions--session-for-id)
                (lambda (_) (list :agent-session-id "parent-session" :title "Parent")))
               ((symbol-function 'bp/agent-orchestration--ensure-trusted) #'ignore)
               ((symbol-function 'bp/agent-session--repo-info)
                (lambda (_) (list :worktree "worktree")))
               ((symbol-function 'bp/agent-orchestration--mark-worker) #'ignore)
               ((symbol-function 'bp/agent-graph--prepare-worker)
                (lambda (&rest arguments)
                  (setq last-prepared (apply original-prepare arguments))))
               ((symbol-function 'bp/agent-sessions--create-terminal)
                (lambda (&rest _)
                  (let ((buffer (generate-new-buffer " *graph-real-worker*")))
                    (push buffer buffers)
                    (setq last-environment bp/agent-sessions--extra-terminal-env)
                    (with-current-buffer buffer
                      (setq-local bp/agent-session-id
                                  (format "worker-%d" (length buffers))))
                    buffer)))
               ((symbol-function 'bp/agent-sessions--terminal-send) #'ignore)
               ((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore))
       (let ((spawn (lambda (type graph-parent)
                      (setq last-prepared nil last-environment nil)
                      (let ((output (bp/agent-orchestration-spawn
                                     "coordinator" type worktree "SECRET-BRIEF-MARKER"
                                     (concat type " worker") "" nil graph-parent)))
                        (list output last-prepared (car buffers) last-environment)))))
         (unwind-protect
             (progn ,@body)
           (mapc (lambda (buffer) (when (buffer-live-p buffer) (kill-buffer buffer)))
                 buffers))))))

(ert-deftest bp/agent-graph-real-spawn-journals-only-in-the-control-plane ()
  "Explicit parent: spawn edges, and no write to any agent's own journal."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent
     "pi-parent" "coordinator" '("turn_started"))
    (let ((parent-before (bp/agent-graph-operations-test--journal "pi-parent")))
      (bp/agent-graph-operations-test--with-spawn-fixture
        (let ((results (mapcar (lambda (type) (funcall spawn type "pi-parent"))
                               '("pi" "claude" "codex"))))
          (dolist (result results)
            (should (string-match-p "Spawned worker-" (nth 0 result)))
            (should (nth 1 result))
            (should (member (format "AGENT_GRAPH_PARENT_INSTANCE_ID=pi-parent")
                            (nth 3 result)))
            (should (member (format "AGENT_GRAPH_INSTANCE_ID=%s"
                                    (plist-get (nth 1 result) :child_instance_id))
                            (nth 3 result)))
            ;; Emacs never creates a journal for the child, Pi or not.
            (should-not (bp/agent-graph-operations-test--journal
                         (plist-get (nth 1 result) :child_instance_id))))
          ;; Only the parent's own producer ever wrote its journal.
          (should (equal parent-before
                         (bp/agent-graph-operations-test--journal "pi-parent")))
          ;; Claude and Codex start when their own first hook arrives.
          (dolist (result (cdr results))
            (let ((type (plist-get (nth 1 result) :agent_type)))
              (bp/agent-graph-worker-hook (nth 2 result) (intern type)
                                          "SessionStart" (concat type "-session"))
              ;; A later hook does not start it a second time.
              (bp/agent-graph-worker-hook (nth 2 result) (intern type)
                                          "Stop" (concat type "-session"))))
          ;; A Pi worker's hook is its producer's business, not Emacs's.
          (bp/agent-graph-worker-hook (nth 2 (car results)) 'pi "SessionStart" "pi-session")
          (should (equal (bp/agent-graph-operations-test--kinds "emacs-control-test-1")
                         '("spawn_requested" "spawn_role" "spawn_attempted"
                           "spawn_requested" "spawn_role" "spawn_attempted"
                           "spawn_requested" "spawn_role" "spawn_attempted"
                           "agent_started" "agent_started")))
          (let ((graph (bp/agent-graph-operations-test--query)))
            (should-not (alist-get 'emacs-control-test-1 (alist-get 'nodes graph)))
            (dolist (result results)
              (let* ((prepared (nth 1 result))
                     (child (bp/agent-graph-operations-test--child graph prepared))
                     (spawn-edge (seq-find (lambda (edge)
                                             (and (equal (alist-get 'kind edge) "spawn")
                                                  (equal (alist-get 'id edge)
                                                         (plist-get prepared :spawn_id))))
                                           (alist-get 'edges graph))))
                (should (equal (alist-get 'parent_instance_id child) "pi-parent"))
                (should (equal (alist-get 'root_trace_id child) "pi-parent-root"))
                (should (equal (alist-get 'runtime_type child)
                               (plist-get prepared :agent_type)))
                (should (equal (alist-get 'from spawn-edge) "pi-parent"))
                (should (equal (alist-get 'to spawn-edge)
                               (plist-get prepared :child_instance_id)))
                (if (equal (plist-get prepared :agent_type) "pi")
                    (progn (should-not (alist-get 'session_started child))
                           (should (equal "starting" (alist-get 'status child))))
                  (should (eq t (alist-get 'session_started child)))
                  (should (equal "agent_hook" (alist-get 'started_evidence child))))))))))
    (dolist (file (directory-files-recursively bp/agent-graph-outbox-root "events.jsonl"))
      (with-temp-buffer
        (insert-file-contents file)
        (should-not (string-match-p "SECRET-BRIEF-MARKER" (buffer-string)))))))

(ert-deftest bp/agent-graph-claude-worker-can-parent-its-own-spawn ()
  "A Claude worker's observed start is evidence for its own explicit spawns."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-parent" "coordinator")
    (bp/agent-graph-operations-test--with-spawn-fixture
      (let* ((claude (funcall spawn "claude" "pi-parent"))
             (claude-id (plist-get (nth 1 claude) :child_instance_id)))
        (bp/agent-graph-worker-hook (nth 2 claude) 'claude "SessionStart" "c-1")
        (should (equal (alist-get 'terminal_id (bp/agent-graph--parent-start claude-id))
                       (buffer-local-value 'bp/agent-session-id (nth 2 claude))))
        (let ((prepared (bp/agent-graph--prepare-worker
                         (buffer-local-value 'bp/agent-session-id (nth 2 claude))
                         "codex" directory "grandchild" claude-id)))
          (should prepared)
          (should (equal (plist-get prepared :parent_instance_id) claude-id))
          (should (equal (plist-get prepared :root_trace_id) "pi-parent-root")))))))

(ert-deftest bp/agent-graph-refuses-unproven-or-foreign-parent ()
  "A claimed parent needs its own start record in the spawning terminal."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-parent" "coordinator")
    (let (diagnostics)
      (cl-letf (((symbol-function 'bp/agent-graph--diagnose)
                 (lambda (format-string &rest arguments)
                   (push (apply #'format format-string arguments) diagnostics))))
        (should-not (bp/agent-graph--prepare-worker
                     "coordinator" "pi" directory "x" "never-started"))
        (should-not (bp/agent-graph--prepare-worker
                     "another-terminal" "pi" directory "x" "pi-parent"))
        (should-not (bp/agent-graph--prepare-worker
                     "coordinator" "pi" directory "x" "emacs-control-test-1"))
        (should-not (bp/agent-graph--prepare-worker
                     "coordinator" "pi" directory "x" "../escape")))
      (should (= 4 (length diagnostics)))
      (should (seq-some (lambda (d) (string-match-p "no start record" d)) diagnostics))
      (should (seq-some (lambda (d) (string-match-p "different terminal" d)) diagnostics))
      ;; Nothing was journaled: a refused parent leaves no edge and no node.
      (should-not (bp/agent-graph-operations-test--journal "emacs-control-test-1"))
      (should (= 1 (alist-get 'nodes (alist-get 'counts
                                                (bp/agent-graph-operations-test--query))))))))

(ert-deftest bp/agent-graph-legacy-spawn-is-a-root-with-inferred-ancestry ()
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-coordinator" "coordinator")
    (bp/agent-graph-operations-test--with-spawn-fixture
      (let* ((result (funcall spawn "claude" ""))
             (prepared (nth 1 result)))
        (should prepared)
        (should-not (plist-get prepared :parent_instance_id))
        (should (member "AGENT_GRAPH_PARENT_INSTANCE_ID=" (nth 3 result)))
        (let* ((graph (bp/agent-graph-operations-test--query))
               (child (bp/agent-graph-operations-test--child graph prepared))
               (kinds (mapcar (lambda (edge) (alist-get 'kind edge))
                              (alist-get 'edges graph))))
          (should-not (alist-get 'parent_instance_id child))
          (should (equal kinds '("child_inferred")))
          (should (equal (alist-get 'from (car (alist-get 'edges graph)))
                         "pi-coordinator")))))))

(ert-deftest bp/agent-graph-real-launch-failure-has-no-child-start ()
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-parent" "coordinator")
    (let ((prepared (bp/agent-graph--prepare-worker
                     "coordinator" "claude" directory "Cannot launch" "pi-parent")))
      (should prepared)
      (bp/agent-graph--note-worker-launch prepared nil "terminal creation failed")
      (let* ((graph (bp/agent-graph-operations-test--query))
             (child (bp/agent-graph-operations-test--child graph prepared))
             (spawn (car (alist-get 'spawns graph))))
        (should (equal "launch_failed" (alist-get 'status child)))
        (should-not (alist-get 'session_started child))
        (should (= 1 (alist-get 'exit_code spawn)))
        (should-not (bp/agent-graph-operations-test--journal
                     (plist-get prepared :child_instance_id)))))))

(ert-deftest bp/agent-graph-real-terminal-exit-is-unknown-not-completion ()
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-parent" "coordinator")
    (let* ((prepared (bp/agent-graph--prepare-worker
                      "coordinator" "claude" directory "Shell exit" "pi-parent"))
           (buffer (generate-new-buffer " *graph-worker-exit*"))
           process)
      (unwind-protect
          (progn
            (with-current-buffer buffer
              (setq-local bp/agent-session-id "worker-exit"))
            (setq process (make-process
                           :name "agent-graph-worker-exit-fixture"
                           :buffer buffer
                           :command '("/bin/sh" "-c" "exit 0")
                           :noquery t :sentinel #'ignore))
            (bp/agent-graph--note-worker-launch prepared "worker-exit")
            (bp/agent-graph--register-worker buffer prepared)
            (bp/agent-graph-worker-hook buffer 'claude "SessionStart" "c-exit")
            (let ((deadline (+ (float-time) 3.0)))
              (while (and (not (buffer-local-value
                                'bp/agent-graph--worker-terminal-noted buffer))
                          (< (float-time) deadline))
                (accept-process-output process 0.02)))
            (should (buffer-local-value 'bp/agent-graph--worker-terminal-noted buffer))
            (let* ((graph (bp/agent-graph-operations-test--query))
                   (child (bp/agent-graph-operations-test--child graph prepared)))
              (should (equal "unknown" (alist-get 'status child)))
              (should (equal "terminal_process_exited" (alist-get 'exit_reason child)))
              (should (equal (last (bp/agent-graph-operations-test--kinds
                                    "emacs-control-test-1")
                                   2)
                             '("agent_started" "invocation_unknown")))))
        (when (and process (process-live-p process)) (delete-process process))
        (when (buffer-live-p buffer) (kill-buffer buffer))))))

(ert-deftest bp/agent-graph-real-kill-stops-worker-and-missing-identity-is-inert ()
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-parent" "coordinator")
    (let* ((prepared (bp/agent-graph--prepare-worker
                      "coordinator" "codex" directory "Stopped worker" "pi-parent"))
           (buffer (generate-new-buffer " *graph-worker-stop*"))
           (plain (generate-new-buffer " *graph-unprepared-stop*"))
           (bp/agent-sessions--db nil)
           (bp/agent-session-id->buffer (make-hash-table :test 'equal))
           (bp/agent-sessions (make-hash-table :test 'equal))
           (bp/agent-orchestration--mail (make-hash-table :test 'equal))
           process plain-process)
      (unwind-protect
          (cl-letf (((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore))
            (with-current-buffer buffer
              (setq-local bp/agent-session-id "worker-stop")
              (add-hook 'kill-buffer-hook #'bp/agent-session--cleanup nil t))
            (setq process (make-process :name "agent-graph-worker-stop-fixture"
                                        :buffer buffer :command '("/bin/cat")
                                        :noquery t :sentinel #'ignore))
            (bp/agent-graph--note-worker-launch prepared "worker-stop")
            (bp/agent-graph--register-worker buffer prepared)
            (bp/agent-graph-worker-hook buffer 'codex "SessionStart" "thread-stop")
            (should (kill-buffer buffer))
            ;; Yield to any queued process sentinel: stop must remain singular.
            (accept-process-output nil 0.05)
            (let* ((graph (bp/agent-graph-operations-test--query))
                   (child (bp/agent-graph-operations-test--child graph prepared)))
              (should (equal "stopped" (alist-get 'status child)))
              (should (equal "terminal_stopped" (alist-get 'exit_reason child)))
              (should (equal (last (bp/agent-graph-operations-test--kinds
                                    "emacs-control-test-1")
                                   2)
                             '("agent_started" "invocation_ended"))))
            ;; The same kill path on an unprepared terminal keeps its old
            ;; behavior and cannot fabricate graph metadata or a new identity.
            (with-current-buffer plain
              (setq-local bp/agent-session-id "unprepared")
              (add-hook 'kill-buffer-hook #'bp/agent-session--cleanup nil t))
            (setq plain-process (make-process :name "agent-graph-plain-stop-fixture"
                                              :buffer plain :command '("/bin/cat")
                                              :noquery t))
            (bp/agent-graph--register-worker plain nil)
            (let ((before (bp/agent-graph-operations-test--kinds "emacs-control-test-1")))
              (should (kill-buffer plain))
              (should (equal before (bp/agent-graph-operations-test--kinds
                                     "emacs-control-test-1")))))
        (when (and process (process-live-p process)) (delete-process process))
        (when (and plain-process (process-live-p plain-process))
          (delete-process plain-process))
        (when (buffer-live-p buffer) (kill-buffer buffer))
        (when (buffer-live-p plain) (kill-buffer plain))))))

(ert-deftest bp/agent-graph-kill-of-detached-process-records-one-end ()
  "A terminal whose process is no longer the buffer's at kill time (ghostel)
gets exactly one end, a stop of its still-live shell; the sentinel that fires
later must not add an unknown one."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "pi-parent" "coordinator")
    (let* ((prepared (bp/agent-graph--prepare-worker
                      "coordinator" "claude" directory "Detached" "pi-parent"))
           (buffer (generate-new-buffer " *graph-worker-detached*"))
           (bp/agent-sessions--db nil)
           (bp/agent-session-id->buffer (make-hash-table :test 'equal))
           (bp/agent-sessions (make-hash-table :test 'equal))
           (bp/agent-orchestration--mail (make-hash-table :test 'equal))
           process)
      (unwind-protect
          (cl-letf (((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore))
            (with-current-buffer buffer
              (setq-local bp/agent-session-id "worker-detached")
              (add-hook 'kill-buffer-hook #'bp/agent-session--cleanup nil t))
            (setq process (make-process :name "agent-graph-worker-detached-fixture"
                                        :buffer buffer :command '("/bin/cat")
                                        :noquery t :sentinel #'ignore))
            (bp/agent-graph--note-worker-launch prepared "worker-detached")
            (bp/agent-graph--register-worker buffer prepared)
            (set-process-buffer process nil)
            (should (kill-buffer buffer))
            (delete-process process)
            (accept-process-output nil 0.1)
            (should (equal (seq-filter
                            (lambda (kind) (string-prefix-p "invocation_" kind))
                            (bp/agent-graph-operations-test--kinds "emacs-control-test-1"))
                           '("invocation_ended"))))
        (when (process-live-p process) (delete-process process))
        (when (buffer-live-p buffer) (kill-buffer buffer))))))

(ert-deftest bp/agent-graph-unprepared-conversation-becomes-a-node ()
  "A Claude or Codex conversation no spawn prepared is adopted at its first hook.
It is a root (no parent is claimed), one node per conversation: a new
conversation in the same terminal ends the old one, a stale SessionEnd from
the old one does not end the new, and a Pi hook adopts nothing."
  (bp/agent-graph-operations-test--with-real-store
    (let ((buffer (generate-new-buffer " *graph-adopted*")))
      (unwind-protect
          (progn
            (with-current-buffer buffer
              (setq-local bp/agent-session-id "term-adopt")
              (setq-local bp/agent-session-title-override "Hand-typed claude"))
            (bp/agent-graph-worker-hook buffer 'pi "SessionStart" "pi-1")
            (should-not (buffer-local-value 'bp/agent-graph--worker-identity buffer))
            (bp/agent-graph-worker-hook buffer 'claude "SessionStart" "conv-1")
            (bp/agent-graph-worker-hook buffer 'claude "UserPromptSubmit" "conv-1")
            (let ((first (plist-get (buffer-local-value 'bp/agent-graph--worker-identity buffer)
                                    :child_instance_id)))
              (bp/agent-graph-worker-hook buffer 'claude "SessionStart" "conv-2")
              (bp/agent-graph-worker-hook buffer 'claude "SessionEnd" "conv-1")
              (let* ((second (plist-get (buffer-local-value 'bp/agent-graph--worker-identity buffer)
                                        :child_instance_id))
                     (graph (bp/agent-graph-operations-test--query))
                     (nodes (alist-get 'nodes graph))
                     (one (alist-get (intern first) nodes))
                     (two (alist-get (intern second) nodes)))
                (should-not (equal first second))
                (should (equal (bp/agent-graph-operations-test--kinds "emacs-control-test-1")
                               '("agent_started" "invocation_ended" "agent_started")))
                (should (equal (alist-get 'role one) "session"))
                (should (equal (alist-get 'label one) "Hand-typed claude"))
                (should (equal (alist-get 'session_id one) "conv-1"))
                (should-not (alist-get 'parent_instance_id one))
                (should (equal (alist-get 'status one) "stopped"))
                (should (equal (alist-get 'exit_reason one) "conversation_replaced"))
                (should (equal (alist-get 'status two) "idle"))
                (should (equal (alist-get 'terminal_id two) "term-adopt"))
                (bp/agent-graph-worker-hook buffer 'claude "SessionEnd" "conv-2")
                (should (equal (alist-get 'status (alist-get (intern second)
                                                             (alist-get 'nodes (bp/agent-graph-operations-test--query))))
                               "stopped")))))
        (when (buffer-live-p buffer) (kill-buffer buffer))))))

(ert-deftest bp/agent-graph-control-sequence-survives-reload ()
  "A fresh sequence cache resumes after the journal's last record."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph--control-record "mail_sent" '((message_id . "a")))
    (bp/agent-graph--control-record "mail_sent" '((message_id . "b")))
    (clrhash bp/agent-graph--control-sequences)
    (bp/agent-graph--control-record "mail_sent" '((message_id . "c")))
    (should (equal (mapcar (lambda (event) (alist-get 'source_seq event))
                           (bp/agent-graph-operations-test--journal "emacs-control-test-1"))
                   '(1 2 3)))
    (should (equal "700" (format "%o" (file-modes (expand-file-name
                                                   "emacs-control-test-1"
                                                   bp/agent-graph-outbox-root)))))
    (should (equal "600" (format "%o" (file-modes (expand-file-name
                                                   "emacs-control-test-1/events.jsonl"
                                                   bp/agent-graph-outbox-root)))))))

(ert-deftest bp/agent-graph-worker-process-reason-does-not-treat-pause-as-death ()
  (cl-letf (((symbol-function 'process-status)
             (lambda (_) 'stop)))
    (should-not (bp/agent-graph--worker-process-reason 'fixture)))
  (dolist (case '((exit . "terminal_process_exited")
                  (signal . "terminal_process_signaled")
                  (failed . "terminal_process_failed")
                  (closed . "terminal_process_closed")))
    (cl-letf (((symbol-function 'process-status)
               (lambda (_) (car case))))
      (should (equal (cdr case)
                     (bp/agent-graph--worker-process-reason 'fixture))))))

(ert-deftest bp/agent-graph-send-reports-stored-message ()
  (let ((stored nil) (reported nil)
        (message-body "private message body"))
    (cl-letf (((symbol-function 'bp/agent-sessions--session-for-id)
               (lambda (id)
                 (list :agent-session-id (concat id "-session"))))
              ((symbol-function 'bp/agent-orchestration--resolve-recipient)
               (lambda (_)
                 (list "recipient" (list :agent-session-id "recipient-session")
                       nil)))
              ((symbol-function 'bp/agent-orchestration--store-message)
               (lambda (id message)
                 (setq stored (cons id message))))
              ((symbol-function 'bp/agent-orchestration-deliver) #'ignore)
              ((symbol-function 'bp/agent-graph-mail-sent)
               (lambda (message) (setq reported message)))
              ((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore))
      (should (string-match-p
               "Sent question to recipient"
               (bp/agent-orchestration-send
                "sender" "recipient" "question" "Subject" message-body)))
      (should (equal (car stored) "recipient"))
      (should (eq (cdr stored) reported))
      (should (equal message-body (plist-get reported :body))))))

(ert-deftest bp/agent-graph-mailbox-send-reports-message ()
  (let ((message (bp/agent-graph-operations-test--message))
        reported)
    (cl-letf (((symbol-function 'bp/agent-orchestration--mail-insert) #'ignore)
              ((symbol-function 'bp/agent-mailbox--archive-sent) #'ignore)
              ((symbol-function 'bp/agent-mailboxes--reload) #'ignore)
              ((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore)
              ((symbol-function 'bp/agent-graph-mail-sent)
               (lambda (msg) (setq reported msg))))
      (should (string-match-p "Sent question to mailbox"
                              (bp/agent-mailbox--send message "/mailbox/")))
      (should (eq message reported)))))

(ert-deftest bp/agent-graph-delivery-is-distinct-from-automatic-consumption ()
  (let* ((buffer (generate-new-buffer " *agent-graph-delivery*"))
         (message (bp/agent-graph-operations-test--message))
         (pending (list message))
         (session (list :status 'stopped :agent-type "other" :buffer buffer))
         (bp/agent-orchestration--mail (make-hash-table :test 'equal))
         delivered read events)
    (puthash "recipient" pending bp/agent-orchestration--mail)
    (unwind-protect
        (cl-letf (((symbol-function 'bp/agent-sessions--session-for-id)
                   (lambda (_) session))
                  ((symbol-function 'bp/agent-orchestration--receptive-p)
                   (lambda (_) t))
                  ((symbol-function 'bp/agent-sessions--db) #'ignore)
                  ((symbol-function 'sqlite-execute) #'ignore)
                  ((symbol-function 'bp/agent-orchestration--paste)
                   (lambda (&rest _) (push 'paste events)))
                  ((symbol-function 'bp/agent-graph-mail-delivered)
                   (lambda (messages)
                     (push 'delivered events)
                     (setq delivered messages)))
                  ((symbol-function 'bp/agent-graph-mail-read)
                   (lambda (messages terminal)
                     (setq read (list messages terminal))))
                  ((symbol-function 'bp/agent-sessions--refresh-if-visible)
                   #'ignore))
          (should (eq 'delivered (bp/agent-orchestration-deliver "recipient")))
          (should (equal delivered pending))
          (should (plist-get message :read))
          (should-not read)
          (should (equal (nreverse events) '(paste delivered))))
      (kill-buffer buffer))))

(ert-deftest bp/agent-graph-delivery-follows-only-accepted-native-queue ()
  (let ((message (bp/agent-graph-operations-test--message))
        (session (list :status 'running :agent-type "codex"
                       :agent-session-id "thread"))
        (bp/agent-orchestration--mail (make-hash-table :test 'equal))
        delivered read accepted)
    (puthash "recipient" (list message) bp/agent-orchestration--mail)
    (cl-letf (((symbol-function 'bp/agent-sessions--session-for-id)
               (lambda (_) session))
              ((symbol-function 'bp/agent-orchestration--codex-queue)
               (lambda (&rest _) accepted))
              ((symbol-function 'bp/agent-sessions--db) #'ignore)
              ((symbol-function 'sqlite-execute) #'ignore)
              ((symbol-function 'bp/agent-graph-mail-delivered)
               (lambda (messages) (setq delivered messages)))
              ((symbol-function 'bp/agent-graph-mail-read)
               (lambda (messages terminal)
                 (setq read (list messages terminal))))
              ((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore))
      (should-not (bp/agent-orchestration-deliver "recipient"))
      (should-not delivered)
      (should-not (plist-get message :read))
      (setq accepted t)
      (should (eq 'queued (bp/agent-orchestration-deliver "recipient")))
      (should (equal delivered (list message)))
      (should (plist-get message :read))
      (should-not read))))

(ert-deftest bp/agent-graph-explicit-check-and-mailbox-consume-report-read ()
  (let ((message (bp/agent-graph-operations-test--message))
        (mailbox-message (bp/agent-graph-operations-test--message "message-2"))
        (bp/agent-orchestration--mail (make-hash-table :test 'equal))
        reads)
    (puthash "reader" (list message) bp/agent-orchestration--mail)
    (cl-letf (((symbol-function 'bp/agent-sessions--session-for-id)
               (lambda (_) (list :agent-session-id "reader-session")))
              ((symbol-function 'bp/agent-orchestration--hydrate) #'ignore)
              ((symbol-function 'bp/agent-sessions--db) #'ignore)
              ((symbol-function 'sqlite-execute) #'ignore)
              ((symbol-function 'bp/agent-sessions--refresh-if-visible) #'ignore)
              ((symbol-function 'bp/agent-graph-mail-read)
               (lambda (messages terminal)
                 (push (list messages terminal) reads)))
              ((symbol-function 'bp/agent-mailbox--claim)
               (lambda (&rest _) (list "/mailbox/")))
              ((symbol-function 'bp/agent-mailbox--unread)
               (lambda (_) (list mailbox-message)))
              ((symbol-function 'bp/agent-mailboxes--reload) #'ignore))
      (bp/agent-orchestration-check "reader" nil)
      (should-not reads)
      (should-not (plist-get message :read))
      (bp/agent-orchestration-check "reader" t)
      (should (equal reads `(((,message) "reader"))))
      (should (plist-get message :read))
      (bp/agent-mailbox--check "reader" '(:agent-session-id "reader-session")
                               "/mailbox/" t)
      (should (equal (car reads) (list (list mailbox-message) "reader")))
      (should (= 2 (length reads)))
      (should (plist-get mailbox-message :read)))))

(ert-deftest bp/agent-graph-mail-helpers-never-record-message-bodies ()
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--write-agent "sender-agent" "sender")
    (let ((message (bp/agent-graph-operations-test--message))
          diagnostics)
      (cl-letf (((symbol-function 'bp/agent-graph--diagnose)
                 (lambda (format-string &rest arguments)
                   (push (apply #'format format-string arguments) diagnostics))))
        (bp/agent-graph-mail-sent message)
        (bp/agent-graph-mail-delivered (list message))
        (bp/agent-graph-mail-read (list message) "reader"))
      (should-not diagnostics)
      (let ((events (bp/agent-graph-operations-test--journal "emacs-control-test-1")))
        (should (equal (mapcar (lambda (event) (alist-get 'kind event)) events)
                       '("mail_sent" "mail_delivered" "mail_read")))
        (dolist (event events)
          (let ((raw (json-serialize event)))
            (should (string-match-p "message-1" raw))
            (should (string-match-p "A bounded subject" raw))
            (should-not (string-match-p "GRAPH-BODY-MARKER" raw)))))
      ;; Only the control journal was written; the sender's is its own.
      (should (equal '("agent_started")
                     (bp/agent-graph-operations-test--kinds "sender-agent")))
      (let ((edge (car (alist-get 'edges (bp/agent-graph-operations-test--query)))))
        (should (equal "message" (alist-get 'kind edge)))
        (should (equal "read" (alist-get 'status edge)))))))

;;;; Claude and Codex observed through their hooks

(defun bp/agent-graph-operations-test--hook (event &rest fields)
  "Return a parsed hook payload for EVENT with FIELDS (alternating key, value).
It has the shape `bp/agent-hook-notify' passes on: a JSON object parsed into
hash tables, as Claude and Codex send it."
  (let ((object (make-hash-table :test 'equal)))
    (puthash "hook_event_name" event object)
    (while fields
      (let ((key (pop fields)) (value (pop fields)))
        (puthash key
                 (if (consp value)
                     (let ((nested (make-hash-table :test 'equal)))
                       (dolist (cell value nested) (puthash (car cell) (cdr cell) nested)))
                   value)
                 object)))
    object))

(defun bp/agent-graph-operations-test--tool (event call-id command &rest fields)
  "Return a Bash tool hook payload for EVENT, CALL-ID and COMMAND, plus FIELDS."
  (apply #'bp/agent-graph-operations-test--hook event
         "tool_name" "Bash" "tool_use_id" call-id
         "tool_input" `(("command" . ,command))
         fields))

(defmacro bp/agent-graph-operations-test--with-conversation (type &rest body)
  "Run BODY with `buffer', terminal \"coordinator\", holding a TYPE conversation.
The conversation is adopted by its first hook, so `conversation' is bound to
its graph id; the terminal is registered as live terminals are."
  (declare (indent 1) (debug t))
  `(let ((buffer (generate-new-buffer " *graph-conversation*"))
         (bp/agent-session-id->buffer (make-hash-table :test 'equal)))
     (unwind-protect
         (progn
           (with-current-buffer buffer
             (setq-local bp/agent-session-id "coordinator"))
           (puthash "coordinator" buffer bp/agent-session-id->buffer)
           (bp/agent-graph-worker-hook buffer ,type "SessionStart" "conv-1"
                                       (bp/agent-graph-operations-test--hook
                                        "SessionStart" "session_id" "conv-1"))
           (let ((conversation (plist-get (buffer-local-value
                                           'bp/agent-graph--worker-identity buffer)
                                          :child_instance_id)))
             ,@body))
       (when (buffer-live-p buffer) (kill-buffer buffer)))))

(defun bp/agent-graph-operations-test--edges (graph kind)
  "Return GRAPH's edges of KIND."
  (seq-filter (lambda (edge) (equal (alist-get 'kind edge) kind))
              (alist-get 'edges graph)))

(ert-deftest bp/agent-graph-hand-started-conversation-parents-its-spawns ()
  "A Claude or Codex coordinator with no graph id in its environment still
parents its workers: Emacs knows the conversation it observed in the terminal."
  (dolist (type '(claude codex))
    (bp/agent-graph-operations-test--with-real-store
      (bp/agent-graph-operations-test--with-conversation type
        (bp/agent-graph-operations-test--with-spawn-fixture
          (let* ((prepared (nth 1 (funcall spawn "pi" "")))
                 (graph (bp/agent-graph-operations-test--query))
                 (child (bp/agent-graph-operations-test--child graph prepared))
                 (edges (bp/agent-graph-operations-test--edges graph "spawn")))
            (should (equal (plist-get prepared :parent_instance_id) conversation))
            (should (equal (alist-get 'parent_instance_id child) conversation))
            (should (= 1 (length edges)))
            (should (equal (alist-get 'from (car edges)) conversation))
            (should-not (bp/agent-graph-operations-test--edges graph "child_inferred"))))))))

(ert-deftest bp/agent-graph-unstarted-or-pi-terminal-gives-no-parent ()
  "Only a started Claude or Codex conversation stands in for a missing id."
  (bp/agent-graph-operations-test--with-real-store
    (let ((buffer (generate-new-buffer " *graph-pi-terminal*"))
          (bp/agent-session-id->buffer (make-hash-table :test 'equal)))
      (unwind-protect
          (progn
            (with-current-buffer buffer
              (setq-local bp/agent-session-id "coordinator"))
            (puthash "coordinator" buffer bp/agent-session-id->buffer)
            (should-not (bp/agent-graph--terminal-conversation "coordinator"))
            (bp/agent-graph-worker-hook buffer 'pi "SessionStart" "pi-1")
            (should-not (bp/agent-graph--terminal-conversation "coordinator"))
            (should-not (bp/agent-graph--terminal-conversation "elsewhere")))
        (kill-buffer buffer)))))

(ert-deftest bp/agent-graph-tool-hooks-record-emacs-agent-waits ()
  "Bash calls to `emacs-agent wait' become supervision edges, in either order,
and nothing of the command beyond the operation is recorded."
  (dolist (type '(claude codex))
    (bp/agent-graph-operations-test--with-real-store
      (bp/agent-graph-operations-test--with-conversation type
        (let ((hook (lambda (event id command)
                      (bp/agent-graph-worker-hook
                       buffer type event "conv-1"
                       (bp/agent-graph-operations-test--tool event id command)))))
          (funcall hook "PreToolUse" "t1" "cd /x && emacs-agent wait --from SECRET-WAIT-ARG")
          (funcall hook "PostToolUse" "t1" "cd /x && emacs-agent wait --from SECRET-WAIT-ARG")
          ;; The end handled first: the late start must not reopen the wait.
          (funcall hook "PostToolUse" "t2" "emacs-agent send-and-wait --to a")
          (funcall hook "PreToolUse" "t2" "emacs-agent send-and-wait --to a")
          ;; Not a wait.
          (funcall hook "PreToolUse" "t3" "echo emacs-agent wait")
          (funcall hook "PreToolUse" "t4" "emacs-agent send --to a")
          (should (equal (bp/agent-graph-operations-test--kinds "emacs-control-test-1")
                         '("agent_started" "wait_started" "wait_ended" "wait_ended")))
          (let ((edges (bp/agent-graph-operations-test--edges
                        (bp/agent-graph-operations-test--query) "supervision")))
            (should (= 2 (length edges)))
            (dolist (edge edges)
              (should (equal (alist-get 'from edge) conversation))
              (should (equal (alist-get 'status edge) "returned"))))
          (with-temp-buffer
            (insert-file-contents
             (expand-file-name "emacs-control-test-1/events.jsonl"
                               bp/agent-graph-outbox-root))
            (should-not (string-match-p "SECRET-WAIT-ARG" (buffer-string)))))))))

(ert-deftest bp/agent-graph-claude-subagent-is-a-child-of-its-conversation ()
  "SubagentStart and SubagentStop bound a Claude subagent; its waits are its own,
and it takes neither the terminal nor the session from its conversation."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--with-conversation 'claude
      (let ((sub (lambda (event &rest fields)
                   (bp/agent-graph-worker-hook
                    buffer 'claude event "conv-1"
                    (apply #'bp/agent-graph-operations-test--hook event
                           "session_id" "conv-1" "agent_id" "a1"
                           "agent_type" "general-purpose" fields)))))
        (funcall sub "SubagentStart")
        (bp/agent-graph-worker-hook
         buffer 'claude "PreToolUse" "conv-1"
         (bp/agent-graph-operations-test--tool
          "PreToolUse" "t1" "emacs-agent wait" "agent_id" "a1"))
        (funcall sub "SubagentStop")
        ;; A straggler from the finished subagent is not the conversation's.
        (bp/agent-graph-worker-hook
         buffer 'claude "PostToolUse" "conv-1"
         (bp/agent-graph-operations-test--tool
          "PostToolUse" "t1" "emacs-agent wait" "agent_id" "a1"))
        (let* ((graph (bp/agent-graph-operations-test--query))
               (nodes (alist-get 'nodes graph))
               (child-id (seq-some (lambda (cell)
                                     (and (equal (alist-get 'role (cdr cell)) "subagent")
                                          (symbol-name (car cell))))
                                   nodes))
               (child (alist-get (intern child-id) nodes))
               (spawns (bp/agent-graph-operations-test--edges graph "spawn"))
               (waits (bp/agent-graph-operations-test--edges graph "supervision")))
          (should (= 2 (length nodes)))
          (should (equal (alist-get 'parent_instance_id child) conversation))
          (should (equal (alist-get 'label child) "general-purpose subagent"))
          (should (equal (alist-get 'status child) "stopped"))
          (should (equal (alist-get 'exit_reason child) "subagent_stop"))
          (should-not (alist-get 'terminal_id child))
          (should-not (alist-get 'session_id child))
          (should (equal (alist-get 'terminal_id (alist-get (intern conversation) nodes))
                         "coordinator"))
          (should (equal (mapcar (lambda (e) (alist-get 'from e)) spawns)
                         (list conversation)))
          (should (equal (mapcar (lambda (e) (alist-get 'from e)) waits)
                         (list child-id)))
          (should (equal (alist-get 'status (car waits)) "waiting")))))))

(ert-deftest bp/agent-graph-codex-subagent-appears-at-its-first-tool-call ()
  "Codex reports no subagent start or stop: the subagent appears at its first
tool hook, and ends as unknown when its terminal closes."
  (bp/agent-graph-operations-test--with-real-store
    (bp/agent-graph-operations-test--with-conversation 'codex
      (dolist (event '("PreToolUse" "PostToolUse"))
        (bp/agent-graph-worker-hook
         buffer 'codex event "conv-1"
         (bp/agent-graph-operations-test--tool
          event "exec-1" "echo sub" "agent_id" "b1" "agent_type" "default")))
      (should (equal (bp/agent-graph-operations-test--kinds "emacs-control-test-1")
                     '("agent_started" "spawn_requested" "spawn_role" "agent_started")))
      (with-current-buffer buffer
        (setq-local bp/agent-graph--worker-process nil))
      (bp/agent-graph--terminal-closed buffer)
      (let* ((nodes (alist-get 'nodes (bp/agent-graph-operations-test--query)))
             (child (seq-some (lambda (cell)
                                (and (equal (alist-get 'role (cdr cell)) "subagent")
                                     (cdr cell)))
                              nodes)))
        (should (equal (alist-get 'runtime_type child) "codex"))
        (should (equal (alist-get 'parent_instance_id child) conversation))
        (should (equal (alist-get 'status child) "unknown"))
        (should (equal (alist-get 'exit_reason child) "terminal_closed"))))))

(provide 'agent-graph-operations-test)
;;; agent-graph-operations-test.el ends here
