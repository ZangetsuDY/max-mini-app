import { test, after } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { saveBufferConfig, bufferPanel, runRequestBuffer, retryRequest } from "../lib/request-buffer.js";
import { parseRequestCard, buildRequestWorkbook } from "../lib/request-card.js";
import { requestMail, validMailbox } from "../lib/request-mail.js";
import { stopLocalStore } from "../lib/local-store.js";

const dir = await mkdtemp(join(tmpdir(), "ck11-buffer-"));
process.env.STORAGE_BACKEND = "local";
process.env.DATA_DIR = dir;
after(async () => { await stopLocalStore(); await rm(dir, {recursive:true, force:true}); });
const card = n => `Заявка СК-11 № ${n}\nUID: do-not-export\nОбъект: Учебный объект\nСодержание работ: Осмотр\nвторой участок\nВнутренний ID: чужое поле\nНачало работ, МСК: 09.12.2026 10:44:15`;
const chat = "-9007199254740993", recipient = "office@example.org";
const start = Date.UTC(2026, 11, 9);
function message(i, at) {
  const num = String(71000 + i);
  return {timestamp:at, body:{mid:"m"+i, attachments:[{filename:"CK11_"+num+".txt", payload:{url:"https://files.max.ru/"+num}}]}};
}

test("Карточка сохраняет содержательные поля, продолжения и исключает служебные поля", () => {
  const parsed = parseRequestCard(card("0071"), "0071");
  assert.deepEqual(parsed.values, {"Объект":"Учебный объект","Содержание работ":"Осмотр\nвторой участок","Начало работ, МСК":"09.12.2026 10:44:15"});
  assert.throws(() => parseRequestCard(card("7"), "8"));
  const bytes = buildRequestWorkbook(parsed);
  const mail = requestMail({id:"abc", number:"0071", recipient}, bytes, "sender@example.org");
  assert.equal(bytes.subarray(0,2).toString(), "PK");
  assert.equal(mail.subject,"Заявка: 0071");
  assert.equal(mail.attachments.length,1);
  assert.equal(mail.attachments[0].filename,"Заявка_0071.xlsx");
  assert(!validMailbox("a@example.org, b@example.org"));
});

test("Буфер пропускает старые сообщения, читает все страницы и конкурентно отправляет каждую карточку один раз", async () => {
  await saveBufferConfig({chatId:chat, recipient, enabled:true}, start);
  const messages = Array.from({length:105}, (_,i) => message(i,start+i-2)).reverse();
  // Only three messages contain a request.
  for (const m of messages) if (!["m0","m100","m104"].includes(m.body.mid)) m.body.attachments=[];
  let now = start+1000, ready = false, calls=0;
  const sent=[];
  const deps = { now:()=>now, ready:()=>ready,
    page:async (id,count,end,begin) => {
      assert.equal(id,chat);calls++;
      return messages.filter(m=>m.timestamp>=begin && m.timestamp<=end).slice(0,count);
    },
    download:async a=>Buffer.from(card(a.url.split("/").pop())),
    send:async (j,x)=>{ assert.equal(x.subarray(0,2).toString(),"PK"); sent.push(j.number); },
  };
  await runRequestBuffer(deps);
  let panel=await bufferPanel();
  assert.equal(calls,2);assert.equal(panel.items.length,2);
  assert(panel.items.every(j=>j.status==="queued"));assert.deepEqual(sent,[]);
  ready=true;
  await Promise.all([runRequestBuffer(deps),runRequestBuffer(deps)]);
  assert.deepEqual(sent.sort(),["71100","71104"]);
  await runRequestBuffer(deps);
  assert.equal(sent.length,2);
  assert((await bufferPanel()).items.every(j=>j.status==="sent" && !("src" in j) && !("card" in j)));

  now+=2000;messages.unshift(message(110,now));
  const uncertain=Object.assign(new Error("connection closed"),{code:"ECONNECTION",command:"CONN"});
  await runRequestBuffer({...deps,send:async()=>{throw uncertain;}});
  panel=await bufferPanel();assert.equal(panel.items[0].status,"uncertain");
  await runRequestBuffer(deps);assert.equal(sent.length,2);
  await retryRequest(panel.items[0].id);
  await runRequestBuffer(deps);assert.equal(sent.length,3);

  now+=2000;messages.unshift(message(111,now));
  await runRequestBuffer({...deps,send:async()=>{throw Object.assign(new Error("busy"),{responseCode:451});}});
  assert.equal((await bufferPanel()).items[0].status,"waiting");
  await runRequestBuffer(deps);assert.equal(sent.length,3);
  now+=61000;await runRequestBuffer(deps);assert.equal(sent.length,4);

  now+=500;messages.unshift(message(112,now));
  await runRequestBuffer({...deps,ready:()=>false});
  await saveBufferConfig({chatId:chat,recipient:"new@example.org",enabled:false}, now+1);
  await runRequestBuffer(deps);assert.equal(sent.length,4);
  await saveBufferConfig({chatId:chat,recipient:"new@example.org",enabled:true},now+2);
  now+=2000;messages.unshift(message(113,now));
  const recipients = {};
  await runRequestBuffer({...deps,send:async j=>{recipients[j.number]=j.recipient;}});
  assert.deepEqual(recipients,{"71112":recipient,"71113":"new@example.org"});
  await runRequestBuffer({...deps,page:async()=>{throw new Error("нет доступа к чату");}});
  assert.match((await bufferPanel()).scanError,/нет доступа/);
});
