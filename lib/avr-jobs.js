import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";

const jobs = new Map();
const ttl = 30 * 60_000;
export function getAvrJob(id, user, chatId) {
  const job = jobs.get(id);
  return job && job.user === user && job.chatId === chatId ? job : null;
}
export function startAvrJob(user, chatId, period) {
  for (const job of jobs.values()) {
    if (job.user === user && job.state === "running") {
      if (
        job.chatId === chatId &&
        job.period.from === period.from &&
        job.period.to === period.to &&
        job.period.fromTime === period.fromTime &&
        job.period.toTime === period.toTime
      )
        return job;
      throw new Error("Дождитесь окончания текущей выгрузки АВР.");
    }
  }
  const job = {
    id: randomUUID(),
    user,
    chatId,
    period,
    state: "running",
    progress: { stage: "Чтение сообщений" },
  };
  const worker = new Worker(new URL("./avr-worker.js", import.meta.url), { workerData: { chatId, period } });
  jobs.set(job.id, job);
  function finish(state, message) {
    if (job.state !== "running") return;
    job.state = state;
    if (message) job.error = message;
    setTimeout(() => jobs.delete(job.id), ttl).unref();
  }
  worker.on("message", (m) => {
    if (m.progress) job.progress = m.progress;
    else if (m.output) {
      job.output = Buffer.from(m.output.buffer, m.output.byteOffset, m.output.byteLength);
      finish("ready");
    } else if (m.error) finish("error", m.error);
  });
  worker.on("error", (e) => finish("error", e.message));
  worker.on("exit", () => finish("error", "Обработка прервалась. Повторите выгрузку."));
  return job;
}
