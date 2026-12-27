// The jobs in the coding rail, a list under each session's row: the running ones, and for a short while those that
// just ended (a success two minutes, a failure three). The rail has no place of its own under a row, so each list is drawn into an element this component adds
// to the row's item (found by the rail's own `data-coding-item`); a session whose row isn't shown has no list.

import { useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { type JobRow, JobsBoard } from "./board.ts";
import styles from "./rail-jobs.module.css";
import { durationText } from "./remote.ts";

const ROWS = ["rows"] as const;

/** How long an ended job stays in the list: a failure longest, since it is the one to notice. */
const SHOWN_AFTER_END_MS = { exited: 2 * 60_000, failed: 3 * 60_000, stopped: 60_000 };

/** How long `job`, ended, stays in the list. */
function shownFor(job: JobRow): number {
	if (job.status === "stopped") return SHOWN_AFTER_END_MS.stopped;
	return job.status === "exited" && job.exitCode === 0 ? SHOWN_AFTER_END_MS.exited : SHOWN_AFTER_END_MS.failed;
}

/** How often the rows are looked for, and the running times drawn again. */
const LOOK_MS = 1000;

const MARK = "data-background-jobs";

/** The jobs to show now, by session. */
export function shownBySession(rows: readonly JobRow[], now: number): Map<string, JobRow[]> {
	const by = new Map<string, JobRow[]>();
	for (const row of rows) {
		if (row.status !== "running" && now - (row.endedAt ?? 0) > shownFor(row)) continue;
		const list = by.get(row.session);
		if (list === undefined) by.set(row.session, [row]);
		else list.push(row);
	}
	for (const list of by.values()) list.sort((a, b) => a.startedAt - b.startedAt);
	return by;
}

/** A job's state in a few characters. */
export function stateOf(job: JobRow, now: number): { tone: "running" | "ok" | "failed" | "stopped"; text: string } {
	if (job.status === "running") return { tone: "running", text: durationText(now - job.startedAt).replace(/\.\d+s$/, "s") };
	if (job.status === "stopped") return { tone: "stopped", text: "stopped" };
	if (job.status === "lost") return { tone: "failed", text: "lost" };
	const took = durationText((job.endedAt ?? now) - job.startedAt).replace(/\.\d+s$/, "s");
	return job.exitCode === 0 ? { tone: "ok", text: took } : { tone: "failed", text: `exit ${job.exitCode ?? "?"}` };
}

/** The element under each of `sessions`' rows to draw into, made where the row shows and removed with its list. */
function useRowTargets(sessions: readonly string[]): ReadonlyMap<string, Element> {
	const [targets, setTargets] = useState<ReadonlyMap<string, Element>>(new Map());
	const key = sessions.join(" ");
	useEffect(() => {
		const wanted = key === "" ? [] : key.split(" ");
		const look = () => {
			const next = new Map<string, Element>();
			for (const session of wanted) {
				const item = document.querySelector(`[data-coding-item="${CSS.escape(session)}"][data-coding-item-of="session"]`);
				if (item === null) continue;
				let target = item.querySelector(`:scope > [${MARK}]`);
				if (target === null) {
					target = document.createElement("div");
					target.setAttribute(MARK, session);
					// Right under the row's own line, above what the session's item shows below it.
					if (item.firstElementChild === null) item.append(target);
					else item.firstElementChild.after(target);
				}
				next.set(session, target);
			}
			for (const stale of document.querySelectorAll(`[${MARK}]`)) {
				if (next.get(stale.getAttribute(MARK) ?? "") !== stale) stale.remove();
			}
			setTargets((before) =>
				before.size === next.size && [...next].every(([session, element]) => before.get(session) === element) ? before : next,
			);
		};
		look();
		const timer = setInterval(look, LOOK_MS);
		return () => clearInterval(timer);
	}, [key]);
	useEffect(
		() => () => {
			for (const left of document.querySelectorAll(`[${MARK}]`)) left.remove();
		},
		[],
	);
	return targets;
}

/** The time now, read again every second while `ticking`. */
function useNow(ticking: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!ticking) return;
		const timer = setInterval(() => setNow(Date.now()), LOOK_MS);
		return () => clearInterval(timer);
	}, [ticking]);
	return now;
}

/** The rail's jobs (see the file's head). Draws nothing where the rail's header shows it. */
export function RailJobs() {
	const hold = useHeld(JobsBoard, {}, ROWS);
	const rows: readonly JobRow[] =
		hold.kind === "loading" || hold.kind === "unavailable" || hold.kind === "failed" ? NONE : hold.held.data.rows;
	const now = useNow(rows.length > 0);
	const bySession = useMemo(() => shownBySession(rows, now), [rows, now]);
	const targets = useRowTargets([...bySession.keys()]);
	return (
		<>
			{[...bySession].map(([session, jobs]) => {
				const target = targets.get(session);
				return target === undefined ? null : createPortal(<JobList jobs={jobs} now={now} />, target, session);
			})}
		</>
	);
}

const NONE: readonly JobRow[] = [];

const STROKE = { fill: "none", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** A job's mark by its state: a turning arc while it runs, a check, a cross, a square for one stopped. */
const MARKS = {
	running: (
		<svg aria-hidden="true" viewBox="0 0 12 12">
			<circle cx="6" cy="6" r="4.5" {...STROKE} opacity="0.25" strokeWidth="1.5" />
			<path d="M6 1.5a4.5 4.5 0 0 1 4.5 4.5" {...STROKE} strokeWidth="1.5" />
		</svg>
	),
	ok: (
		<svg aria-hidden="true" viewBox="0 0 12 12">
			<path d="M2.5 6.4l2.3 2.3 4.7-5.2" {...STROKE} strokeWidth="1.6" />
		</svg>
	),
	failed: (
		<svg aria-hidden="true" viewBox="0 0 12 12">
			<path d="M3 3l6 6M9 3l-6 6" {...STROKE} strokeWidth="1.6" />
		</svg>
	),
	stopped: (
		<svg aria-hidden="true" viewBox="0 0 12 12">
			<rect fill="currentColor" height="6" rx="1" width="6" x="3" y="3" />
		</svg>
	),
};

function JobList({ jobs, now }: { readonly jobs: readonly JobRow[]; readonly now: number }) {
	return (
		<div className={styles.list} data-background-job-list="">
			{jobs.map((job) => {
				const state = stateOf(job, now);
				return (
					<div className={`${styles.job} ${styles[state.tone]}`} key={`${job.conversation}:${job.id}`} title={job.command}>
						<span className={styles.mark}>{MARKS[state.tone]}</span>
						<span className={styles.name}>{job.name ?? job.command}</span>
						<span className={styles.state}>{state.text}</span>
					</div>
				);
			})}
		</div>
	);
}
