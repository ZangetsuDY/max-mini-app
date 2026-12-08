import { redisCommand } from "./runtime-store.js";
const KEY = "lenenergo:max-mini-app:avr:chat-id";
export async function getAvrChat() {
  return String((await redisCommand("GET", KEY)) || "");
}
export async function saveAvrChat(value) {
  if (typeof value !== "string" || (value.trim() && !/^-?[1-9]\d{0,18}$/.test(value.trim())))
    throw new Error("Введите числовой ID чата MAX, при необходимости со знаком минус.");
  const chatId = value.trim();
  if (chatId) {
    if ((await redisCommand("SET", KEY, chatId)) !== "OK") throw new Error("Не удалось сохранить ID чата");
  } else await redisCommand("DEL", KEY);
  return chatId;
}
