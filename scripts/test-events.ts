/**
 * Checks for the task events (task-events.ts): one multi-agent:task_start and one multi-agent:task_end per task, with
 * the usage and tool calls of that task only, for tasks that settle, are handled by a command, fail to send or crash,
 * and for a worker that starts with counters carried over (revive). No model calls: this script also plays the worker
 * (`--mode rpc`, see fakeWorker).
 *
 *   node scripts/test-events.ts
 *
 * Needs Node >= 22.18. pi's own packages are found through the `pi` on PATH (see scripts/lib/pi-packages.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

if (process.argv.includes("--mode")) fakeWorker();
else await main();

function fakeWorker(): void {
	const out = (o: object) => process.stdout.write(`${JSON.stringify(o)}\n`);
	const usage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: { total: 0.01 } };
	const message = (text: string) => out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage } });
	readline.createInterface({ input: process.stdin }).on("line", (line) => {
		const cmd = JSON.parse(line);
		const reply = (data: object = {}) => out({ type: "response", id: cmd.id, command: cmd.type, success: true, data });
		if (cmd.type === "get_state") return reply({ model: { provider: "fake", id: "m" }, thinkingLevel: "high", sessionFile: "/tmp/fake.jsonl", sessionId: process.argv.includes("worker:c") ? undefined : "fake-session", isStreaming: false });
		if (cmd.type !== "prompt") return reply({});
		const text = String(cmd.message);
		if (text === "handled") return reply({ disposition: "handled" });
		if (text === "fail") return out({ type: "response", id: cmd.id, command: cmd.type, success: false, error: "refused" });
		reply({});
		out({ type: "agent_start" });
		out({ type: "turn_start" });
		if (text === "crash") {
			message("half way");
			setTimeout(() => process.exit(3), 100);
			return;
		}
		const k = Number(text.split(" ")[1]);
		for (let i = 0; i < k; i++) {
			out({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "read", args: { path: `f${i}` } });
			message(`ok ${i + 1} of ${k}`);
		}
		out({ type: "agent_settled", aborted: false });
	});
	process.stdin.on("end", () => process.exit(0));
}

async function main(): Promise<void> {
	const { extensionModule } = await import("./lib/pi-packages.ts");
	const { Worker } = await import(extensionModule("worker.ts"));
	const E = await import(extensionModule("task-events.ts"));

	let failures = 0;
	const check = (name: string, ok: boolean, detail = "") => {
		if (!ok) failures++;
		console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n      ${detail}`}`);
	};
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const until = async (ok: () => boolean, ms: number) => {
		const end = Date.now() + ms;
		while (!ok() && Date.now() < end) await sleep(50);
		return ok();
	};
	const host = { dialog: async () => ({ cancelled: true }), notify() {} };
	const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ma-events-"));
	const events: { event: string; data: any }[] = [];
	const starts = () => events.filter((e) => e.event === E.TASK_START_EVENT);
	const ends = () => events.filter((e) => e.event === E.TASK_END_EVENT);
	const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
	const usageIs = (u: any, n: number) =>
		u.input === 10 * n && u.output === 5 * n && u.cacheRead === 3 * n && u.cacheWrite === 2 * n && near(u.cost, 0.01 * n);
	const newWorker = async (name: string, role?: string) => {
		const w: any = new Worker({ name, cwd: process.cwd(), runDir, notify: true, thinking: "max", role }, host);
		w.config.extraArgs = [];
		E.watchTasks(w, (event: string, data: unknown) => events.push({ event, data }));
		await w.start();
		return w;
	};

	check("event names", E.TASK_START_EVENT === "multi-agent:task_start" && E.TASK_END_EVENT === "multi-agent:task_end");

	const role = "You are a reviewer.\nChange no files.\n";
	const w = await newWorker("w", role);
	await w.prompt("calls 1");
	await until(() => ends().length === 1, 5000);
	await w.prompt("calls 2");
	await until(() => ends().length === 2, 5000);
	check("2 tasks: 2 starts, 2 ends", starts().length === 2 && ends().length === 2, JSON.stringify(events));
	const [s1, s2] = starts().map((e) => e.data);
	const [e1, e2] = ends().map((e) => e.data);
	check(
		"start payload: name, task, model, cwd, sessionFile, startedAt",
		s1.name === "w" && s1.task === "calls 1" && s1.model === "fake/m" && s1.cwd === process.cwd() && s1.sessionFile === "/tmp/fake.jsonl" && s1.startedAt > 0,
		JSON.stringify(s1),
	);
	check("start payload: thinking is the level of get_state (high), not the configured one (max)", s1.thinking === "high" && s2.thinking === "high", JSON.stringify(s1));
	check("start payload: the role text, unchanged, for the first task and again for the next one", s1.role === role && s2.role === role, JSON.stringify([s1, s2]));
	check("start payload: the session id of get_state", s1.sessionId === "fake-session" && s2.sessionId === "fake-session", JSON.stringify([s1, s2]));
	check("task 1 end: usage and tool calls of task 1", usageIs(e1.usage, 1) && e1.toolCalls === 1, JSON.stringify(e1));
	check("task 2 end: only the deltas of task 2", usageIs(e2.usage, 2) && e2.toolCalls === 2, JSON.stringify(e2));
	check(
		"end payload: task, status, result, times",
		e2.name === "w" && e2.task === "calls 2" && e2.status === "idle" && e2.result === "ok 2 of 2" && e2.sessionFile === "/tmp/fake.jsonl" && e2.startedAt === s2.startedAt && e2.endedAt >= e2.startedAt,
		JSON.stringify(e2),
	);
	check("order: start, end, start, end", events.map((e) => e.event.split(":")[1]).join() === "task_start,task_end,task_start,task_end");

	await w.prompt("handled");
	const handled = ends().at(-1)?.data;
	check("handled by a command: one start, one end, no usage", starts().length === 3 && ends().length === 3 && handled.task === "handled" && usageIs(handled.usage, 0) && handled.toolCalls === 0, JSON.stringify(handled));
	const error = await w.prompt("fail").then(() => undefined, (e: Error) => e);
	const failed = ends().at(-1)?.data;
	check("refused prompt: an end with status error", !!error && starts().length === 4 && ends().length === 4 && failed.task === "fail" && failed.status === "error", JSON.stringify(failed));
	await w.stop();
	check("stopping an idle worker emits nothing", events.length === 8, String(events.length));

	const c = await newWorker("c", " \n\t");
	await c.prompt("crash");
	await until(() => ends().length === 5, 5000);
	const crashed = ends().at(-1)?.data;
	check("crash: an end with status crashed and the usage so far", starts().length === 5 && crashed?.name === "c" && crashed.status === "crashed" && usageIs(crashed.usage, 1), JSON.stringify(crashed));

	const blank = starts().at(-1)?.data;
	check("a blank role and an unknown session id are not in the start", blank?.name === "c" && blank.role === undefined && blank.sessionId === undefined, JSON.stringify(blank));

	const r = await newWorker("r");
	r.usage.input = 1000;
	r.usage.cost = 5;
	r.toolCalls = 7;
	await r.prompt("calls 1");
	await until(() => ends().length === 6, 5000);
	const revived = ends().at(-1)?.data;
	check("a worker without a role: no role in the start", starts().at(-1)?.data.name === "r" && starts().at(-1)?.data.role === undefined, JSON.stringify(starts().at(-1)));
	check("carried-over counters are not part of the task", starts().length === 6 && usageIs(revived.usage, 1) && revived.toolCalls === 1, JSON.stringify(revived));
	await r.stop();

	process.env.PI_MULTI_AGENT_DIR = runDir;
	process.env.PI_MULTI_AGENT_IDLE_MINUTES = "0";
	process.env.PI_MULTI_AGENT_HEALTH_INTERVAL = "0";
	delete process.env.PI_MULTI_AGENT_ROLE;
	delete process.env.PI_MULTI_AGENT_WORKER_ARGS;
	const { default: multiAgent } = await import(extensionModule("index.ts"));
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const sent: any[] = [];
	multiAgent({
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand() {},
		registerMessageRenderer() {},
		on: (event: string, h: any) => handlers.set(event, h),
		sendMessage: (message: any) => sent.push(message),
		appendEntry() {},
	});
	const ctx = {
		hasUI: false,
		mode: "rpc",
		cwd: process.cwd(),
		ui: { notify() {}, setWidget() {} },
		sessionManager: { getSessionId: () => "events-test", getBranch: () => [] },
		hasPendingMessages: () => false,
	};
	await handlers.get("session_start")({}, ctx);
	const spawnError = await tools
		.get("worker_spawn")
		.execute("call", { name: "old-pi", task: "calls 1" }, undefined, undefined, ctx)
		.then(() => undefined, (e: Error) => e);
	const reported = await until(() => sent.length >= 1, 5000);
	check("a pi without events: the task runs and is reported", !spawnError && reported, String(spawnError ?? JSON.stringify(sent)));
	await handlers.get("session_shutdown")?.({}, ctx);

	const t: any = new Worker({ name: "t", cwd: process.cwd(), runDir, notify: true }, host);
	t.config.extraArgs = [];
	E.watchTasks(t, () => {
		throw new Error("listener failed");
	});
	await t.start();
	const firstError = await t.prompt("calls 1").then(() => undefined, (e: Error) => e);
	const firstDone = await until(() => !t.busy, 5000);
	const secondError = await t.prompt("calls 1").then(() => undefined, (e: Error) => e);
	const secondDone = await until(() => !t.busy, 5000);
	check(
		"a throwing listener does not reach the worker: 2 tasks run, back to idle",
		!firstError && !secondError && firstDone && secondDone && t.status === "idle" && t.tasks === 2,
		`${firstError ?? ""} ${secondError ?? ""} ${t.status} ${t.tasks}`,
	);
	await t.stop();
	check("a throwing listener: the process stays up after the worker exits", true);

	fs.rmSync(runDir, { recursive: true, force: true });
	console.log(failures ? `\n${failures} failed` : "\nall passed");
	process.exit(failures ? 1 : 0);
}
