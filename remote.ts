// What runs on the job's machine, as POSIX shell through the session's environment there, and how its answers are
// read. Values reach a script as environment variables, never spliced into its text. A POSIX job is a process group of its
// own, so it outlives the command that started it and is stopped as one.

/** Starts a job. Variables: JOB_TOKEN, JOB_ID, JOB_CMD, JOB_CWD. Prints `JOB <pid> <dir>`. */
export const START_SCRIPT = `
set -e
dir="\${XDG_STATE_HOME:-$HOME/.local/state}/pi-roam-jobs/$JOB_TOKEN/$JOB_ID"
mkdir -p "$dir"
printf '%s' "$JOB_CMD" > "$dir/command"
cat > "$dir/run.sh" <<'RUN'
dir=$1
cd "$2" 2>/dev/null || { echo "cannot enter $2"; echo 127 > "$dir/exit"; exit 127; }
if command -v bash >/dev/null 2>&1; then bash -c "$(cat "$dir/command")"; else sh -c "$(cat "$dir/command")"; fi
code=$?
echo "$code" > "$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"
RUN
if command -v setsid >/dev/null 2>&1; then
	setsid nohup sh "$dir/run.sh" "$dir" "$JOB_CWD" > "$dir/log" 2>&1 < /dev/null &
else
	set -m
	nohup sh "$dir/run.sh" "$dir" "$JOB_CWD" > "$dir/log" 2>&1 < /dev/null &
fi
pid=$!
echo "$pid" > "$dir/pid"
printf 'JOB %s %s\\n' "$pid" "$dir"
`;

/**
 * Reads a job's state and a piece of its log. Variables: JOB_DIR, JOB_PID, JOB_MAX (most bytes), and JOB_OFFSET (from
 * this byte) or JOB_LATEST (the newest bytes). Prints `STATE`, `SIZE`, `FROM` and `READ` lines, `---`, then the bytes.
 */
const POSIX_STATE = `
if [ -f "$JOB_DIR/exit" ]; then printf 'STATE exit %s\\n' "$(cat "$JOB_DIR/exit")"
elif kill -0 "$JOB_PID" 2>/dev/null; then echo 'STATE running'
else echo 'STATE gone'; fi
`;

export const READ_LOG = `
size=$(wc -c < "$JOB_DIR/log" 2>/dev/null | tr -d ' ')
size=\${size:-0}
from=\${JOB_OFFSET:-0}
if [ -n "$JOB_LATEST" ]; then from=$((size - JOB_LATEST)); fi
if [ "$from" -lt 0 ]; then from=0; fi
if [ "$from" -gt "$size" ]; then from=$size; fi
read=$((size - from))
if [ "$read" -gt "$JOB_MAX" ]; then read=$JOB_MAX; fi
printf 'SIZE %s\\nFROM %s\\nREAD %s\\n---\\n' "$size" "$from" "$read"
if [ "$read" -gt 0 ]; then tail -c +"$((from + 1))" "$JOB_DIR/log" | head -c "$read"; fi
`;

export const STATUS_SCRIPT = POSIX_STATE + READ_LOG;

/** Stops a job's process group: TERM, then KILL after two seconds. Variable: JOB_PID. */
export const STOP_SCRIPT = `
kill -TERM -- "-$JOB_PID" 2>/dev/null || kill -TERM "$JOB_PID" 2>/dev/null
i=0
while [ "$i" -lt 20 ]; do
	kill -0 -- "-$JOB_PID" 2>/dev/null || kill -0 "$JOB_PID" 2>/dev/null || exit 0
	sleep 0.1
	i=$((i + 1))
done
kill -KILL -- "-$JOB_PID" 2>/dev/null || kill -KILL "$JOB_PID" 2>/dev/null
exit 0
`;

/** Removes a job's folder. Variable: JOB_DIR. */
export const REMOVE_SCRIPT = `
case "$JOB_DIR" in */pi-roam-jobs/*) rm -rf "$JOB_DIR" ;; esac
`;

/** What the start script printed: the job's pid and folder. */
export function parseStart(output: string): { pid: number; dir: string } | undefined {
	const match = /^JOB (\d+) (.+)$/m.exec(output);
	if (match === null) return undefined;
	return { pid: Number(match[1]), dir: match[2]!.trim() };
}

/** A job as its machine sees it now, with a piece of its log. */
export type JobSnapshot = {
	state: "running" | "gone" | "exit" | "stopped";
	exitCode?: number;
	/** The log's size in bytes. */
	size: number;
	/** Where the piece starts, and where the next one does. */
	from: number;
	next: number;
	text: string;
};

/** What the status script printed. */
export function parseStatus(output: string): JobSnapshot | undefined {
	const cut = output.indexOf("\n---\n");
	if (cut < 0) return undefined;
	const head = output.slice(0, cut);
	const state = /^STATE (running|gone|exit|stopped)(?: (-?\d+))?$/m.exec(head);
	const size = /^SIZE (\d+)$/m.exec(head);
	const from = /^FROM (\d+)$/m.exec(head);
	const read = /^READ (\d+)$/m.exec(head);
	if (state === null || size === null || from === null || read === null) return undefined;
	const start = Number(from[1]);
	return {
		state: state[1] as JobSnapshot["state"],
		...(state[1] === "exit" ? { exitCode: state[2] === undefined ? -1 : Number(state[2]) } : {}),
		size: Number(size[1]),
		from: start,
		next: start + Number(read[1]),
		text: output.slice(cut + "\n---\n".length),
	};
}

/** A matcher for `pattern`: a JavaScript regular expression (multiline), or plain text where it isn't one. */
export function matcher(pattern: string): (text: string) => string | undefined {
	let expression: RegExp | undefined;
	try {
		expression = new RegExp(pattern, "m");
	} catch {
		expression = undefined;
	}
	return (text) => {
		const lines = text.split("\n");
		for (const line of lines) {
			if (expression === undefined ? line.includes(pattern) : expression.test(line)) return line.trim().slice(0, 500);
		}
		return undefined;
	};
}

/** How long to sleep between two looks at a job of this age: often at first, then less. */
export function pollDelay(ageMs: number): number {
	if (ageMs < 30_000) return 1000;
	if (ageMs < 10 * 60_000) return 3000;
	return 10_000;
}

/** A duration for people: `4.2s`, `3m 10s`, `2h 5m`. */
export function durationText(ms: number): string {
	const seconds = Math.max(0, ms) / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
