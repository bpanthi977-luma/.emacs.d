"use strict";
/** Execute with system node: `node --test agent-sessions-pi-hook-test.js`. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const hook = require("./agent-sessions-pi-hook.ts");

// A fake emacsclient that logs each form it is given and, asked for steer
// mail, writes RESPONSE (if any) to the file the form names.
function fakeEmacs(t, response) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hook-test-"));
	const log = path.join(dir, "forms.log");
	const script = path.join(dir, "emacsclient");
	fs.writeFileSync(
		script,
		`#!/bin/sh
form="$2"; [ "$1" = --no-wait ] && form="$3"
printf '%s\\n' "$form" >> '${log}'
case "$form" in
  "(bp/agent-orchestration-pi-steer-mail "*)
    ${response ? `file=$(printf '%s' "$form" | sed 's/.*" "\\(.*\\)")$/\\1/')
    cat > "$file" <<'JSON'
${JSON.stringify(response)}
JSON` : ":"}
    ;;
esac
`,
		{ mode: 0o755 },
	);
	const saved = { ...process.env };
	process.env.PATH = `${dir}:${process.env.PATH}`;
	process.env.EMACS_AGENT_SESSION_ID = "123-4";
	t.after(() => {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const forms = () =>
		fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
	return forms;
}

function load() {
	const handlers = new Map();
	const sent = [];
	const pi = {
		on(name, handler) {
			handlers.set(name, handler);
		},
		sendUserMessage(text, options) {
			sent.push({ text, options });
		},
	};
	hook.default(pi);
	return { handlers, sent };
}

test("steers mail Emacs offers at turn_end, then confirms it", (t) => {
	const forms = fakeEmacs(t, { ids: ["m-1", "m-2"], text: "agent mail" });
	const { handlers, sent } = load();
	handlers.get("turn_end")({}, {});
	assert.deepEqual(sent, [{ text: "agent mail", options: { deliverAs: "steer" } }]);
	const logged = forms();
	assert.equal(logged.length, 2);
	assert.match(logged[0], /^\(bp\/agent-orchestration-pi-steer-mail "123-4" "/);
	assert.equal(logged[1], `(bp/agent-orchestration-pi-steered "123-4" '("m-1" "m-2"))`);
});

test("steers and confirms nothing when Emacs offers no mail", (t) => {
	const forms = fakeEmacs(t, null);
	const { handlers, sent } = load();
	handlers.get("turn_end")({}, {});
	assert.deepEqual(sent, []);
	assert.equal(forms().length, 1);
});

test("leaves mail unconfirmed when pi refuses the steer", (t) => {
	const forms = fakeEmacs(t, { ids: ["m-1"], text: "agent mail" });
	const handlers = new Map();
	hook.default({
		on: (name, handler) => handlers.set(name, handler),
		sendUserMessage() {
			throw new Error("refused");
		},
	});
	handlers.get("turn_end")({}, {});
	assert.equal(forms().length, 1);
});
