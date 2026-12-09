import { createTransport } from "../third_party/nodemailer/nodemailer.js";

export function validMailbox(value) {
  return typeof value === "string" && value.length <= 254 &&
    /^[а-яёa-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[а-яёa-z0-9-]+\.)+[а-яёa-z0-9-]+$/iu.test(value);
}

export function smtpSettings(env = process.env) {
  const missing = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"].filter(k => !env[k]);
  const port = Number(env.SMTP_PORT || 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535) missing.push("SMTP_PORT");
  if (env.SMTP_FROM && !validMailbox(env.SMTP_FROM)) missing.push("SMTP_FROM (адрес отправителя)");
  return { ready: !missing.length, missing, port };
}

export function requestMail(job, content, from) {
  return {
    from, to: job.recipient, subject: "Заявка: " + job.number,
    text: `Карточка заявки № ${job.number} во вложении.`,
    messageId: `<ck11.${job.id}@${from.split("@")[1]}>`,
    attachments: [{
      filename: `Заявка_${job.number}.xlsx`, content,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }],
  };
}

export async function sendRequestMail(job, content) {
  const env = process.env, { ready, port } = smtpSettings(env);
  if (!ready) throw new Error("Не настроен SMTP.");
  const transport = createTransport({
    host: env.SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 45000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  const info = await transport.sendMail(requestMail(job, content, env.SMTP_FROM));
  if (!info.accepted?.length) throw Object.assign(new Error("SMTP не принял получателя."), { code: "EENVELOPE" });
}
