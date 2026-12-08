import { parentPort, workerData } from "node:worker_threads";
import { collectAvr } from "./avr-source.js";
try {
  const bytes = await collectAvr(workerData.chatId, workerData.period, (progress) =>
    parentPort.postMessage({ progress }),
  );
  const output = Uint8Array.from(bytes);
  parentPort.postMessage({ output }, [output.buffer]);
} catch (error) {
  parentPort.postMessage({ error: error.message || "Не удалось сформировать книгу" });
}
