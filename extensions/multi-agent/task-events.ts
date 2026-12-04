import type { RecordEvent, Worker } from "./worker.ts";

export const TASK_START_EVENT = "multi-agent:task_start";
export const TASK_END_EVENT = "multi-agent:task_end";

export interface TaskUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface TaskStartEvent {
	name: string;
	task?: string;
	model?: string;
	thinking?: string;
	role?: string;
	cwd: string;
	sessionFile?: string;
	sessionId?: string;
	startedAt: number;
}

export interface TaskEndEvent {
	name: string;
	task?: string;
	status: Worker["status"];
	result?: string;
	sessionFile?: string;
	startedAt: number;
	endedAt: number;
	usage: TaskUsage;
	toolCalls: number;
}

function usageOf(w: Worker): TaskUsage {
	return { input: w.usage.input, output: w.usage.output, cacheRead: w.usage.cacheRead, cacheWrite: w.usage.cacheWrite, cost: w.usage.cost };
}

function usageSince(w: Worker, before: TaskUsage): TaskUsage {
	return {
		input: w.usage.input - before.input,
		output: w.usage.output - before.output,
		cacheRead: w.usage.cacheRead - before.cacheRead,
		cacheWrite: w.usage.cacheWrite - before.cacheWrite,
		cost: w.usage.cost - before.cost,
	};
}

export function watchTasks(worker: Worker, emit: (event: string, data: unknown) => void): void {
	const safeEmit = (event: string, data: TaskStartEvent | TaskEndEvent) => {
		try {
			emit(event, data);
		} catch {
			/* ignore */
		}
	};
	let open: { task?: string; startedAt: number; usage: TaskUsage; toolCalls: number } | undefined;
	worker.on("record", (event: RecordEvent) => {
		if (worker.busy && !open) {
			open = { task: event.task, startedAt: worker.taskStartedAt ?? Date.now(), usage: usageOf(worker), toolCalls: worker.toolCalls };
			safeEmit(TASK_START_EVENT, {
				name: worker.name,
				task: open.task,
				model: worker.model,
				thinking: worker.thinkingLevel,
				role: worker.config.role?.trim() ? worker.config.role : undefined,
				cwd: worker.config.cwd,
				sessionFile: worker.sessionFile,
				sessionId: worker.sessionId,
				startedAt: open.startedAt,
			} satisfies TaskStartEvent);
		} else if (!worker.busy && open) {
			const start = open;
			open = undefined;
			safeEmit(TASK_END_EVENT, {
				name: worker.name,
				task: start.task,
				status: worker.status,
				result: worker.result ?? (worker.lastText || undefined),
				sessionFile: worker.sessionFile,
				startedAt: start.startedAt,
				endedAt: worker.taskFinishedAt ?? Date.now(),
				usage: usageSince(worker, start.usage),
				toolCalls: worker.toolCalls - start.toolCalls,
			} satisfies TaskEndEvent);
		}
	});
}
