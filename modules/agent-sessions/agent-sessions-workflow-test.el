;;; agent-sessions-workflow-test.el --- Tests for shared workflows  -*- lexical-binding: t; -*-

(require 'ert)
(require 'cl-lib)
(require 'agent-sessions)

;; Mail, spawn and terminal code paths append agent-graph control events.  A
;; test must never write into the user's real outbox, which the live collector
;; ingests into the shared graph, so the whole run gets a private one.
(setq bp/agent-graph-outbox-root
      (file-name-as-directory (make-temp-file "agent-graph-test-outbox-" t)))
(add-hook 'kill-emacs-hook
          (lambda () (ignore-errors (delete-directory bp/agent-graph-outbox-root t))))
(require 'agent-sessions-test)

(defconst bp/agent-workflow-test--graph
  "digraph {
  plan [label=\"Write the plan\"];
  plan -> code -> test;
  test -> code [label=\"fails\"];
  test -> done;
}
")

(defmacro bp/agent-workflow-test--with-session (&rest body)
  "Run BODY against a temp database with `session' as the sharing session.
The share entry points resolve any terminal id to `session', and refreshing
the dashboard or a workflow buffer is a no-op."
  (declare (indent 0) (debug t))
  `(bp/agent-sessions-test--with-temp-db
     (let ((session (list :agent-session-id "thread-1")))
       (cl-letf (((symbol-function 'bp/agent-sessions--session-for-share)
                  (lambda (&rest _) session))
                 ((symbol-function 'bp/agent-sessions--refresh-if-visible)
                  #'ignore))
         ,@body))))

(defun bp/agent-workflow-test--share (name content &optional description)
  "Share CONTENT as workflow NAME through a file, as `emacs-share' does."
  (let ((file (make-temp-file "workflow-test-" nil ".dot" content)))
    (unwind-protect
        (bp/agent-sessions-share-workflow "terminal" name file description)
      (delete-file file))))

(defun bp/agent-workflow-test--find (session name)
  (bp/agent-workflows--find (bp/agent-sessions--session-note-keys session)
                            name))

;;;; DOT parsing

(ert-deftest bp/agent-workflow-parses-nodes-edges-and-close ()
  (let ((graph (bp/agent-workflows-parse-dot bp/agent-workflow-test--graph)))
    (should (equal '("plan" "code" "test" "done") (plist-get graph :nodes)))
    (should (equal '(("plan" . "code") ("code" . "test") ("test" . "code")
                     ("test" . "done"))
                   (plist-get graph :edges)))
    (should (plist-get graph :directed))
    (should (eq ?} (aref bp/agent-workflow-test--graph
                         (plist-get graph :close))))))

(ert-deftest bp/agent-workflow-parses-the-rest-of-dot ()
  ;; Attribute statements, graph attributes, ports, comments, quoted ids,
  ;; subgraphs as edge endpoints, and `strict'.
  (let ((graph (bp/agent-workflows-parse-dot
                "strict digraph G {
                   rankdir=LR; node [shape=box];
                   # an indented preprocessor line
                   a -> {b c} // fan out
                   subgraph cluster_x { d; \"e \\\"f\\\"\" }
                   /* port */ c:out:s -> \"e \\\"f\\\"\"
                 }")))
    (should (equal '("a" "b" "c" "d" "e \"f\"") (plist-get graph :nodes)))
    (should (equal '(("a" . "b") ("a" . "c") ("c" . "e \"f\""))
                   (plist-get graph :edges)))))

(ert-deftest bp/agent-workflow-undirected-edges-go-both-ways ()
  (let ((graph (bp/agent-workflows-parse-dot "graph { a -- b }")))
    (should-not (plist-get graph :directed))
    (should (equal '(("a" . "b") ("b" . "a")) (plist-get graph :edges)))))

(ert-deftest bp/agent-workflow-parse-errors-name-the-problem ()
  (should (string-match-p "Expected a node at `}'"
                          (bp/agent-workflows--parse "digraph { a -> }")))
  (should (string-match-p "Expected `}' at the end"
                          (bp/agent-workflows--parse "digraph { a -> b")))
  (should (string-match-p "Expected `digraph'"
                          (bp/agent-workflows--parse "flowchart { a }")))
  (should (string-match-p "Unexpected text after the graph"
                          (bp/agent-workflows--parse "digraph { a } b"))))

;;;; Sharing, stepping, closing

(ert-deftest bp/agent-workflow-share-step-and-count-visits ()
  (bp/agent-workflow-test--with-session
    (should (equal "Shared workflow fix; steps: plan, code, test, done"
                   (bp/agent-workflow-test--share
                    "fix" bp/agent-workflow-test--graph "Fix the bug")))
    (dolist (step '("plan" "code" "test" "code"))
      (should (equal (format "Workflow fix: %s" step)
                     (bp/agent-sessions-workflow-state
                      "terminal" "fix" step (and (equal step "test")
                                                 "two failures")))))
    (let ((workflow (bp/agent-workflow-test--find session "fix")))
      (should (eq 'open (plist-get workflow :status)))
      (should (equal "code" (plist-get workflow :state)))
      (should (equal '("plan" "code" "test" "code") (plist-get workflow :path)))
      (should (= 2 (gethash "code" (plist-get workflow :visits))))
      (should (equal "Fix the bug" (plist-get workflow :description)))
      ;; A comment belongs to its transition: the next step without one clears it.
      (should-not (plist-get workflow :comment)))
    (should (equal "code" (bp/agent-sessions--session-steps session)))))

(ert-deftest bp/agent-workflow-refuses-unknown-steps-and-workflows ()
  (bp/agent-workflow-test--with-session
    (should (string-prefix-p "No workflow named `fix'"
                             (bp/agent-sessions-workflow-state
                              "terminal" "fix" "plan")))
    (bp/agent-workflow-test--share "fix" bp/agent-workflow-test--graph)
    (should (equal "Unknown step `deploy' in workflow fix; expected one of \
plan, code, test, done"
                   (bp/agent-sessions-workflow-state
                    "terminal" "fix" "deploy")))
    (should (string-prefix-p "Not a DOT graph: Expected a node"
                             (bp/agent-workflow-test--share
                              "broken" "digraph { a -> }")))
    (should (equal "A workflow needs a name (--name)"
                   (bp/agent-workflow-test--share
                    "" bp/agent-workflow-test--graph)))
    ;; Nothing refused was recorded.
    (should-not (bp/agent-workflow-test--find session "broken"))
    (should-not (plist-get (bp/agent-workflow-test--find session "fix") :path))))

(ert-deftest bp/agent-workflow-records-a-jump-with-no-edge ()
  (bp/agent-workflow-test--with-session
    (bp/agent-workflow-test--share "fix" bp/agent-workflow-test--graph)
    (bp/agent-sessions-workflow-state "terminal" "fix" "code")
    (should (equal "Workflow fix: plan (no edge code -> plan; drawn dashed)"
                   (bp/agent-sessions-workflow-state "terminal" "fix" "plan")))
    (should (equal '(("code" . "plan"))
                   (bp/agent-workflows--jumps
                    '("code" "plan" "code")
                    (bp/agent-workflows-parse-dot
                     bp/agent-workflow-test--graph))))))

(ert-deftest bp/agent-workflow-close-then-reopen-keeps-history ()
  (bp/agent-workflow-test--with-session
    (bp/agent-workflow-test--share "fix" bp/agent-workflow-test--graph "Fix it")
    (bp/agent-sessions-workflow-state "terminal" "fix" "code")
    (should (equal "Closed workflow fix"
                   (bp/agent-sessions-workflow-close "terminal" "fix" "gave up")))
    (should (equal "Workflow fix is already closed"
                   (bp/agent-sessions-workflow-close "terminal" "fix")))
    (let ((workflow (bp/agent-workflow-test--find session "fix")))
      (should (eq 'closed (plist-get workflow :status)))
      (should (equal "gave up" (plist-get workflow :comment))))
    ;; A closed workflow leaves the state column.
    (should-not (bp/agent-sessions--session-steps session))
    ;; Entering a step reopens it.
    (bp/agent-sessions-workflow-state "terminal" "fix" "code")
    (should (eq 'open (plist-get (bp/agent-workflow-test--find session "fix")
                                 :status)))
    ;; So does sharing again after the line was removed, and a re-share
    ;; without a description keeps the old one and the visit counts.
    (bp/agent-sessions-workflow-close "terminal" "fix")
    (bp/agent-workflows--append (bp/agent-sessions--session-note-keys session)
                                "fix" "dismiss")
    (should (eq 'dismissed (plist-get (bp/agent-workflow-test--find session "fix")
                                      :status)))
    (bp/agent-workflow-test--share "fix" "digraph { code -> ship }")
    (let ((workflow (bp/agent-workflow-test--find session "fix")))
      (should (eq 'open (plist-get workflow :status)))
      (should (equal "Fix it" (plist-get workflow :description)))
      (should (= 2 (gethash "code" (plist-get workflow :visits))))
      (should (equal "code" (plist-get workflow :state))))
    ;; Steps are checked against the replacement graph.
    (should (string-prefix-p "Unknown step `plan'"
                             (bp/agent-sessions-workflow-state
                              "terminal" "fix" "plan")))))

(ert-deftest bp/agent-workflow-close-can-enter-a-last-step ()
  (bp/agent-workflow-test--with-session
    (bp/agent-workflow-test--share "fix" bp/agent-workflow-test--graph)
    (bp/agent-sessions-workflow-state "terminal" "fix" "test")
    ;; An unknown step is refused and records nothing: the workflow stays open.
    (should (string-prefix-p "Unknown step `ship'"
                             (bp/agent-sessions-workflow-close
                              "terminal" "fix" nil nil "ship")))
    (should (eq 'open (plist-get (bp/agent-workflow-test--find session "fix")
                                 :status)))
    (should (equal "Closed workflow fix at done"
                   (bp/agent-sessions-workflow-close
                    "terminal" "fix" "all green" nil "done")))
    (let ((workflow (bp/agent-workflow-test--find session "fix")))
      (should (eq 'closed (plist-get workflow :status)))
      (should (equal "done" (plist-get workflow :state)))
      (should (equal '("test" "done") (plist-get workflow :path)))
      (should (equal "all green" (plist-get workflow :comment))))
    ;; An empty step, as the command sends without --state, is no step.
    (bp/agent-sessions-workflow-state "terminal" "fix" "code")
    (should (equal "Closed workflow fix"
                   (bp/agent-sessions-workflow-close "terminal" "fix" "" nil "")))
    (should (equal '("test" "done" "code")
                   (plist-get (bp/agent-workflow-test--find session "fix")
                              :path)))))

(ert-deftest bp/agent-workflow-workflows-are-per-session-and-ordered ()
  (bp/agent-workflow-test--with-session
    (bp/agent-workflow-test--share "first" "digraph { a -> b }")
    (bp/agent-workflow-test--share "second" "digraph { x -> y }")
    (bp/agent-sessions-workflow-state "terminal" "second" "x")
    (bp/agent-sessions-workflow-state "terminal" "first" "b")
    (should (equal '("first" "second")
                   (mapcar (lambda (w) (plist-get w :name))
                           (bp/agent-workflows--session-workflows
                            (bp/agent-sessions--session-note-keys session)))))
    (should (equal "b|x" (bp/agent-sessions--session-steps session)))
    (let ((other (list :agent-session-id "thread-2")))
      (should-not (bp/agent-workflows--session-workflows
                   (bp/agent-sessions--session-note-keys other))))))

(ert-deftest bp/agent-workflow-events-follow-the-durable-identity ()
  (bp/agent-sessions-test--with-temp-db
    ;; Shared from a bare terminal, then `claude' starts and the session
    ;; gains an id: the workflow moves onto the id, as a note does.
    (bp/agent-workflows--append '(("session" "*vterm*")) "fix" "define"
                                :content "digraph { a }")
    (let ((keys '(("session" "thread-1") ("session" "*vterm*"))))
      (should (bp/agent-workflows--find keys "fix"))
      (bp/agent-workflows--append keys "fix" "state" :state "a")
      (should (equal '((2))
                     (sqlite-select (bp/agent-sessions--db)
                                    "SELECT count(*) FROM workflow_events
                                      WHERE owner_key = 'thread-1'"))))))

;;;; Display

(ert-deftest bp/agent-workflow-steps-share-the-state-column ()
  (should (equal "LEARN|a|b" (bp/agent-sessions--state-column-text "LEARN" "a|b")))
  (should (equal "a|b" (bp/agent-sessions--state-column-text nil "a|b")))
  (should (equal "LEARN" (bp/agent-sessions--state-column-text "LEARN" nil)))
  (with-temp-buffer
    (let* ((row (bp/agent-sessions--row-text "    " "LEARN" "Title\n" 'default
                                             nil "test"))
           (step (+ 4 (length "LEARN|"))))
      (should (string-prefix-p "    LEARN|test " row))
      (should (equal '(bp/agent-session-workflow-step default)
                     (get-text-property step 'font-lock-face row)))
      (should (equal '(bp/agent-session-state-learn default)
                     (get-text-property 4 'font-lock-face row))))
    ;; A column wider than any state widens the column for every row.
    (setq bp/agent-sessions--state-column-content-width 30)
    (should (= 31 (bp/agent-sessions--state-column-width)))))

(defun bp/agent-workflow-test--line (content path &optional status comment)
  "The plain dashboard line for a workflow over CONTENT that took PATH."
  (substring-no-properties
   (bp/agent-sessions--workflow-line
    (list :name "fix" :status (or status 'open) :content content :path path
          :comment comment)
    "")))

(ert-deftest bp/agent-workflow-line-shows-past-current-and-future ()
  ;; A plain chain: the past, the current step in brackets, what remains.
  (should (equal "◆ fix  edit → test → [suite] → commit → done\n"
                 (bp/agent-workflow-test--line
                  "digraph { edit -> test -> suite -> commit -> done }"
                  '("edit" "test" "suite"))))
  ;; Branches show at most two alternatives, and the line stops at five
  ;; arrows, the last one to `…'.
  (should (equal "◆ fix  edit → test → [suite] → [f1|f2] → [f3|f4|…] → …  — why\n"
                 (bp/agent-workflow-test--line
                  "digraph { edit -> test -> suite -> {f1 f2}; f1 -> {f3 f4};
                             f2 -> f5; f3 -> f6 -> f7 }"
                  '("edit" "test" "suite") 'open "why\nmore")))
  ;; A long past gives way to the future, keeping two steps of context.
  (should (equal "◆ fix  … → c → d → [e] → f → …\n"
                 (bp/agent-workflow-test--line
                  "digraph { a -> b -> c -> d -> e -> f -> g -> h }"
                  '("a" "b" "c" "d" "e"))))
  ;; At the end of the plan the past gets all five arrows.
  (should (equal "◆ fix  … → c → d → e → f → [g]\n"
                 (bp/agent-workflow-test--line
                  "digraph { a -> b -> c -> d -> e -> f -> g }"
                  '("a" "b" "c" "d" "e" "f" "g"))))
  ;; Not started: the plan from its first steps.
  (should (equal "◆ fix  not started: plan → code → test → [done|code] → test → …\n"
                 (bp/agent-workflow-test--line
                  "digraph { plan -> code -> test -> done; test -> code }" nil)))
  ;; Closed: only where it went, no brackets and no future.
  (should (equal "◇ fix  a → b  (closed)\n"
                 (bp/agent-workflow-test--line "digraph { a -> b -> c }"
                                               '("a" "b") 'closed)))
  (should (equal "◆ fix  not started\n"
                 (bp/agent-workflow-test--line "digraph { a -> }" nil))))

(defconst bp/agent-workflow-test--colors
  '(:bg "#292b2e" :fg "#b2b2b2" :current "#a45bad" :current-text "#ffffff"
        :visited "#44602e" :jump "#e0211d"))

(ert-deftest bp/agent-workflow-decoration-highlights-and-still-parses ()
  (let* ((graph (bp/agent-workflows-parse-dot bp/agent-workflow-test--graph))
         (visits (make-hash-table :test 'equal)))
    (puthash "code" 2 visits)
    (puthash "plan" 1 visits)
    (let ((dot (bp/agent-workflows--decorate
                bp/agent-workflow-test--graph graph "code" visits
                '(("code" . "plan")) bp/agent-workflow-test--colors)))
      (should (string-match-p
               (regexp-quote "\"code\" [style=filled fillcolor=\"#a45bad\" \
fontcolor=\"#ffffff\" color=\"#a45bad\" penwidth=2.5 \
xlabel=<<font color=\"#b2b2b2\">×2</font>>]")
               dot))
      (should (string-match-p
               (regexp-quote "\"plan\" [style=filled fillcolor=\"#44602e\" \
fontcolor=\"#b2b2b2\"]")
               dot))
      (should (string-match-p
               (regexp-quote "\"code\" -> \"plan\" [style=dashed color=\"#e0211d\"")
               dot))
      ;; The agent's own statements are kept, and the result is still DOT
      ;; with the same nodes.
      (should (string-match-p "label=\"fails\"" dot))
      (should (equal (plist-get graph :nodes)
                     (plist-get (bp/agent-workflows-parse-dot dot) :nodes))))))

(ert-deftest bp/agent-workflow-decoration-colours-the-latest-transition ()
  (let* ((graph (bp/agent-workflows-parse-dot bp/agent-workflow-test--graph))
         (visits (make-hash-table :test 'equal))
         (latest (bp/agent-workflows--latest '("plan" "code" "test") graph))
         (dot (bp/agent-workflows--decorate
               bp/agent-workflow-test--graph graph "test" visits nil
               bp/agent-workflow-test--colors latest)))
    (should (equal '("code" . "test") latest))
    ;; Strict, so the re-declared edge merges into the agent's edge
    ;; instead of being drawn beside it.
    (should (string-prefix-p "strict digraph {" dot))
    (should (string-match-p
             (regexp-quote "\"code\" -> \"test\" [color=\"#a45bad\" penwidth=2.5]")
             dot))
    ;; The parser lists the re-declared edge twice; Graphviz, strict, once.
    (should (equal (plist-get graph :edges)
                   (seq-uniq (plist-get (bp/agent-workflows-parse-dot dot)
                                        :edges)))))
  ;; A latest step taken with no edge colours its dashed jump instead.
  (let* ((graph (bp/agent-workflows-parse-dot "strict digraph { a -> b }"))
         (dot (bp/agent-workflows--decorate
               "strict digraph { a -> b }" graph "a"
               (make-hash-table :test 'equal) '(("b" . "a"))
               bp/agent-workflow-test--colors '("b" . "a"))))
    ;; Already strict: not made strict twice.
    (should (string-prefix-p "strict digraph { a -> b" dot))
    (should (string-match-p
             (regexp-quote "\"b\" -> \"a\" [style=dashed color=\"#a45bad\"")
             dot)))
  ;; No transition yet, or one from a step the graph no longer has.
  (let ((graph (bp/agent-workflows-parse-dot "digraph { a -> b }")))
    (should-not (bp/agent-workflows--latest '("a") graph))
    (should-not (bp/agent-workflows--latest '("gone" "a") graph))))

(ert-deftest bp/agent-workflow-colors-follow-the-theme ()
  ;; Colours a batch Emacs's terminal palette has exactly: it would snap
  ;; any other to the nearest one it does have.
  (cl-letf (((symbol-function 'face-attribute)
             (lambda (face attribute &rest _)
               (pcase (list face attribute)
                 ('(default :background) "#ffffff")
                 ('(default :foreground) "#0000ff")
                 ('(success :foreground) "#00ff00")
                 ('(error :foreground) "#ff0000")
                 ('(bp/agent-session-workflow-step :foreground) "#ffff00")
                 (_ 'unspecified)))))
    (let ((colors (bp/agent-workflows--colors)))
      (should (equal "#ffffff" (plist-get colors :bg)))
      (should (equal "#0000ff" (plist-get colors :fg)))
      (should (equal "#ffff00" (plist-get colors :current)))
      ;; Black reads on a light fill, white on a dark one.
      (should (equal "#000000" (plist-get colors :current-text)))
      (should (equal "#b2ffb2" (plist-get colors :visited)))
      (should (equal "#ff0000" (plist-get colors :jump))))
    ;; A face with no colour set falls back rather than failing.
    (should (equal "#123456" (bp/agent-workflows--face-color
                              'bold :foreground "#123456"))))
  (should (equal "#000000" (bp/agent-workflows--mix "#000000" "#ffffff" 0)))
  (should (equal "#ffffff" (bp/agent-workflows--mix "#000000" "#ffffff" 1))))

(ert-deftest bp/agent-workflow-buffer-steps-through-history ()
  (bp/agent-workflow-test--with-session
    (bp/agent-workflow-test--share "fix" bp/agent-workflow-test--graph "Fix it")
    (bp/agent-sessions-workflow-state "terminal" "fix" "plan")
    (bp/agent-sessions-workflow-state "terminal" "fix" "code" "starting")
    (cl-letf (((symbol-function 'executable-find) (lambda (_) nil))
              ((symbol-function 'pop-to-buffer) #'ignore))
      (bp/agent-workflows-open session "fix")
      (with-current-buffer (get-buffer "*workflow fix (thread-1)*")
        (unwind-protect
            (progn
              (should (string-match-p "Event 3/3 .* Entered code (from plan)  (latest)"
                                      (buffer-string)))
              (should (string-match-p "  starting" (buffer-string)))
              (should (string-match-p "Graphviz is not installed" (buffer-string)))
              (bp/agent-workflow-previous)
              (should (string-match-p "Event 2/3 .* Entered plan" (buffer-string)))
              (should (string-match-p "Path: plan\n" (buffer-string)))
              (bp/agent-workflow-first)
              (should (string-match-p "Event 1/3 .* Graph shared" (buffer-string)))
              (should (string-match-p "Path: not started" (buffer-string)))
              (bp/agent-workflow-previous)
              (should (= 0 bp/agent-workflow--cursor))
              ;; At the latest event the buffer follows new ones.
              (bp/agent-workflow-last)
              (should-not bp/agent-workflow--cursor)
              (bp/agent-sessions-workflow-state "terminal" "fix" "test")
              (should (string-match-p "Event 4/4 .* Entered test" (buffer-string))))
          (kill-buffer))))))

;;;; The command

(ert-deftest bp/agent-workflow-cli-passes-stdin-through-a-file ()
  (let* ((bin (make-temp-file "workflow-cli-bin-" t))
         (log (make-temp-file "workflow-cli-log-"))
         (process-environment
          (append (list (concat "PATH=" bin ":" (getenv "PATH"))
                        "EMACS_AGENT_SESSION_ID=terminal-1"
                        (concat "FAKE_LOG=" log))
                  process-environment))
         (script (expand-file-name
                  "bin/emacs-share"
                  (file-name-directory (locate-library "agent-sessions")))))
    (unwind-protect
        (progn
          ;; A stand-in emacsclient: log the form and the graph file it names.
          (with-temp-file (expand-file-name "emacsclient" bin)
            (insert "#!/bin/sh\n"
                    "printf '%s\\n' \"$2\" >> \"$FAKE_LOG\"\n"
                    "f=$(printf '%s' \"$2\" | sed -n "
                    "'s/^(bp\\/agent-sessions-share-workflow \"[^\"]*\" \"[^\"]*\" \"\\([^\"]*\\)\".*/\\1/p')\n"
                    "[ -n \"$f\" ] && cat \"$f\" >> \"$FAKE_LOG\"\n"
                    "echo '\"Shared workflow fix; steps: a, b\"'\n"))
          (set-file-modes (expand-file-name "emacsclient" bin) #o755)
          (with-temp-buffer
            (insert "digraph { a -> b }\n")
            (should (= 0 (call-process-region
                          (point-min) (point-max) script nil t nil
                          "workflow" "--name" "fix" "--description" "Say \"hi\""))))
          (let ((logged (with-temp-buffer (insert-file-contents log)
                                          (buffer-string))))
            (should (string-match
                     "(bp/agent-sessions-share-workflow \"terminal-1\" \"fix\" \"\\([^\"]+\\)\" \"Say \\\\\"hi\\\\\"\" \"\")"
                     logged))
            ;; Emacs got the graph, and the temporary file is gone afterwards.
            (should (string-match-p "digraph { a -> b }" logged))
            (should-not (file-exists-p (match-string 1 logged))))
          ;; --close passes its last step, if any, after the agent id.
          (with-temp-buffer
            (should (= 0 (call-process script nil t nil "workflow" "--name" "fix"
                                       "--close" "--state" "b"))))
          (should (string-match-p
                   "(bp/agent-sessions-workflow-close \"terminal-1\" \"fix\" \"\" \"\" \"b\")"
                   (with-temp-buffer (insert-file-contents log) (buffer-string))))
          ;; Mixed forms are refused without calling Emacs.
          (with-temp-buffer
            (should (= 1 (call-process script nil t nil "workflow" "--name" "fix"
                                       "--file" "x.dot" "--close")))
            (should (string-match-p "--close takes only" (buffer-string)))))
      (delete-directory bin t)
      (delete-file log))))

;; Not only workflows: every subcommand goes through `call'.
(ert-deftest bp/agent-sessions-share-cli-prints-one-error-line ()
  (let* ((bin (make-temp-file "share-cli-bin-" t))
         (graph (make-temp-file "share-cli-graph-" nil ".dot" "digraph { a }"))
         (process-environment
          (append (list (concat "PATH=" bin ":" (getenv "PATH"))
                        "EMACS_AGENT_SESSION_ID=terminal-1")
                  process-environment))
         (script (expand-file-name
                  "bin/emacs-share"
                  (file-name-directory (locate-library "agent-sessions")))))
    (unwind-protect
        (progn
          ;; An Emacs that cannot be reached.
          (with-temp-file (expand-file-name "emacsclient" bin)
            (insert "#!/bin/sh\necho '*ERROR*: Database locked' >&2\nexit 1\n"))
          (set-file-modes (expand-file-name "emacsclient" bin) #o755)
          (dolist (args (list (list "file" graph)
                              (list "link" "pr" "https://github.com/a/b/pull/1")
                              (list "state" "DONE")
                              (list "workflow" "--name" "x" "--state" "a")))
            (with-temp-buffer
              (should (= 1 (apply #'call-process script nil t nil args)))
              (should (equal "emacs-share: could not reach Emacs: \
*ERROR*: Database locked\n"
                             (buffer-string))))))
      (delete-directory bin t)
      (delete-file graph))))

(provide 'agent-sessions-workflow-test)
;;; agent-sessions-workflow-test.el ends here
