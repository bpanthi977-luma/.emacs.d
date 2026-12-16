;;; agent-graph-lifecycle-test.el --- Isolated agent graph lifecycle tests  -*- lexical-binding: t; -*-

;;; Code:

(require 'ert)
(require 'cl-lib)

(require 'agent-graph)

(defmacro bp/agent-graph-test--with-temp-directory (&rest body)
  "Run BODY with `directory' bound to a removed-on-exit temporary directory."
  (declare (indent 0) (debug t))
  `(let ((directory (make-temp-file "agent-graph-test-" t)))
     (unwind-protect
         (progn ,@body)
       (ignore-errors (delete-directory directory t)))))


(defun bp/agent-graph-test--fake-program (directory)
  "Write a stand-in graph program under DIRECTORY and return its path.
It logs its arguments and each stdin command to `log' beside it, prints
`text' for --text, and exits when stdin closes, as the real window does."
  (let ((program (expand-file-name "agent-graph" directory))
        (log (expand-file-name "log" directory)))
    (with-temp-file program
      (insert "#!/bin/sh\n"
              (format "echo \"args $*\" >> '%s'\n" log)
              "case \"$1\" in --text) echo text; exit 0;; esac\n"
              (format "while read -r line; do echo \"cmd $line\" >> '%s'; done\n" log)
              (format "echo eof >> '%s'\n" log)))
    (set-file-modes program #o755)
    program))

(defun bp/agent-graph-test--log (directory)
  "Return the lines the stand-in program logged under DIRECTORY."
  (let ((file (expand-file-name "log" directory)))
    (when (file-exists-p file)
      (with-temp-buffer
        (insert-file-contents file)
        (split-string (buffer-string) "\n" t)))))

(defun bp/agent-graph-test--wait (predicate)
  "Wait up to five seconds for PREDICATE to return non-nil, and return it."
  (let ((deadline (+ (float-time) 5)) value)
    (while (and (not (setq value (funcall predicate))) (< (float-time) deadline))
      (accept-process-output nil 0.05))
    value))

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


(ert-deftest bp/agent-graph-install-only-installs-the-pi-extension ()
  (let (installed)
    (cl-letf (((symbol-function 'bp/agent-graph--install-pi-extension)
               (lambda () (setq installed t) "/fixture/agent-graph-pi.ts"))
              ((symbol-function 'make-process)
               (lambda (&rest _) (error "Install must not start a process"))))
      (should (equal (bp/agent-graph-install) "/fixture/agent-graph-pi.ts"))
      (should installed))))

(ert-deftest bp/agent-graph-view-starts-raises-and-stops-one-owned-window ()
  (skip-unless (executable-find "sh"))
  (bp/agent-graph-test--with-temp-directory
    (let* ((bp/agent-graph-executable (bp/agent-graph-test--fake-program directory))
           (bp/agent-graph-outbox-root (expand-file-name "outbox/" directory))
           (bp/agent-graph--window nil)
           (process (bp/agent-graph-view)))
      (unwind-protect
          (progn
            (should (process-live-p process))
            (should (eq (bp/agent-graph-view) process))
            (should (bp/agent-graph-test--wait
                     (lambda () (member "cmd raise" (bp/agent-graph-test--log directory)))))
            (should (equal (car (bp/agent-graph-test--log directory))
                           (format "args --emacs --outbox %s"
                                   (expand-file-name bp/agent-graph-outbox-root))))
            (should (bp/agent-graph-stop))
            (should (bp/agent-graph-test--wait (lambda () (not (process-live-p process)))))
            (should (member "eof" (bp/agent-graph-test--log directory)))
            (should-not (bp/agent-graph-stop)))
        (when (process-live-p process) (delete-process process))))))

(ert-deftest bp/agent-graph-view-restarts-a-window-older-than-the-build ()
  (skip-unless (executable-find "sh"))
  (bp/agent-graph-test--with-temp-directory
    (let* ((bp/agent-graph-executable (bp/agent-graph-test--fake-program directory))
           (bp/agent-graph-outbox-root directory)
           (bp/agent-graph--window nil)
           (old (bp/agent-graph-view))
           new)
      (unwind-protect
          (progn
            (set-file-times bp/agent-graph-executable (time-add nil 60))
            (setq new (bp/agent-graph-view))
            (should-not (eq new old))
            (should (bp/agent-graph-test--wait (lambda () (not (process-live-p old)))))
            (should (process-live-p new))
            (should (eq (bp/agent-graph-view) new)))
        (dolist (process (list old new))
          (when (process-live-p process) (process-send-eof process)))))))

(ert-deftest bp/agent-graph-stop-leaves-processes-it-did-not-start ()
  (let ((bp/agent-graph--window nil)
        (other (make-process :name "agent-graph-unrelated" :command '("sleep" "30")
                             :noquery t)))
    (unwind-protect
        (progn
          (should-not (bp/agent-graph-stop))
          (should (process-live-p other)))
      (delete-process other))))

(ert-deftest bp/agent-graph-view-explains-a-missing-build ()
  (let ((bp/agent-graph-executable "/nonexistent/agent-graph")
        (bp/agent-graph--window nil))
    (should-error (bp/agent-graph-view) :type 'user-error)
    (should-error (bp/agent-graph-current-text) :type 'user-error)))

(ert-deftest bp/agent-graph-current-text-passes-outbox-and-time ()
  (skip-unless (executable-find "sh"))
  (bp/agent-graph-test--with-temp-directory
    (let ((bp/agent-graph-executable (bp/agent-graph-test--fake-program directory))
          (bp/agent-graph-outbox-root directory))
      (should (equal (bp/agent-graph-current-text "2026-12-15T09:30:00Z") "text\n"))
      (should (equal (car (bp/agent-graph-test--log directory))
                     (format "args --text --outbox %s --at 2026-12-15T09:30:00Z"
                             (expand-file-name directory)))))))

(ert-deftest bp/agent-graph-current-text-reads-a-real-outbox ()
  "The built program summarizes a temporary outbox of one journal."
  (skip-unless (file-executable-p bp/agent-graph-executable))
  (bp/agent-graph-test--with-temp-directory
    (let ((bp/agent-graph-outbox-root directory)
          (journal (expand-file-name "agent-1/events.jsonl" directory)))
      (make-directory (file-name-directory journal) t)
      (with-temp-file journal
        (insert (json-serialize
                 '((schema_version . 1) (event_id . "event-1")
                   (agent_instance_id . "agent-1") (source_seq . 1)
                   (occurred_at . "2026-12-15T09:00:00.000Z") (kind . "agent_started")
                   (payload . ((root_trace_id . "agent-1") (agent_instance_id . "agent-1")
                               (runtime_type . "pi") (label . "fixture agent")))))
                "\n"))
      (let ((text (bp/agent-graph-current-text)))
        (should (string-match-p "1 nodes" text))
        (should (string-match-p "fixture agent" text))))))

(provide 'agent-graph-lifecycle-test)
;;; agent-graph-lifecycle-test.el ends here
