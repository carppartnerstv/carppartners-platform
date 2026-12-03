// =====================================================================
// Servicio de envío de emails por SMTP (cuenta de correo ya existente,
// no un proveedor tipo Resend). Un SMTP mal configurado o caído NUNCA debe
// tumbar el backend ni romper el flujo que lo dispara (registro, contacto,
// etc.) — todo error se loguea y se traga aquí.
// =====================================================================
import nodemailer from 'nodemailer';
// Submódulo interno de nodemailer (el mismo que usa transporter.sendMail por
// dentro) — lo usamos aparte solo para quedarnos con el MIME crudo de lo
// enviado y poder archivarlo en "Enviados" por IMAP (ver services/imap.js:
// appendToSent). No cambia nada del envío real, que sigue yendo por
// transporter.sendMail(mailOptions) como siempre.
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { config } from '../config/index.js';

const hasSmtpConfig = !!(config.mail.smtpHost && config.mail.smtpUser && config.mail.smtpPass);

// Timeouts cortos: si el puerto SMTP está bloqueado por un firewall (sin
// RST, el paquete simplemente se pierde), sin esto nodemailer espera su
// timeout por defecto (2 minutos) tanto en verify() como en sendMail() —
// aquí lo acotamos a unos segundos para que un SMTP inalcanzable degrade
// rápido en vez de dejar la petición/verificación colgada.
const SMTP_CONNECTION_TIMEOUT_MS = 8_000;
const SMTP_SOCKET_TIMEOUT_MS = 15_000;

export const transporter = hasSmtpConfig
  ? nodemailer.createTransport({
      host: config.mail.smtpHost,
      port: config.mail.smtpPort,
      secure: config.mail.smtpSecure,
      auth: { user: config.mail.smtpUser, pass: config.mail.smtpPass },
      connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      greetingTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    })
  : null;

// Se llama una vez al arrancar el servidor (server.js). Nunca lanza.
export async function verifyMailConnection() {
  if (!transporter) {
    console.warn(
      '[mail] SMTP no configurado (faltan SMTP_HOST/SMTP_USER/SMTP_PASS) — los emails se omitirán.',
    );
    return;
  }
  try {
    await transporter.verify();
    console.log('[mail] Conexión SMTP verificada correctamente.');
  } catch (err) {
    console.error('[mail] No se pudo verificar la conexión SMTP:', err.message);
  }
}

function buildRawMessage(mailOptions) {
  return new Promise((resolve, reject) => {
    new MailComposer(mailOptions).compile().build((err, message) => {
      if (err) reject(err);
      else resolve(message);
    });
  });
}

/**
 * Envía un email. Nunca lanza — si falla (o si SMTP no está configurado),
 * loguea y devuelve { sent: false } para que el flujo que lo llama pueda
 * seguir adelante igualmente (p. ej. el registro no debe fallar si el email
 * de bienvenida no sale).
 */
export async function sendMail({ to, subject, html, text, inReplyTo, references }) {
  if (!transporter) {
    console.warn(`[mail] SMTP no configurado; se omite envío a ${to} ("${subject}")`);
    return { sent: false };
  }
  const mailOptions = { from: config.mail.from, to, subject, html, text, inReplyTo, references };
  try {
    // inReplyTo/references: solo los usa la respuesta manual desde la
    // pestaña "Correo" del panel — así el cliente de correo del
    // destinatario la enlaza con el hilo original en vez de verla como un
    // mensaje suelto. nodemailer los soporta de forma nativa.
    await transporter.sendMail(mailOptions);
  } catch (err) {
    console.error(`[mail] Error enviando a ${to} ("${subject}"):`, err.message);
    return { sent: false };
  }
  // Snapshot del MIME ya enviado, solo para que el llamador (reply/compose
  // de la pestaña "Correo") pueda archivarlo en "Enviados" por IMAP — si
  // esto falla, el envío ya ha salido de todas formas, así que no debe
  // tumbar la respuesta al cliente.
  let raw = null;
  try {
    raw = await buildRawMessage(mailOptions);
  } catch (err) {
    console.error(`[mail] No se pudo generar la copia para archivar ("${subject}"):`, err.message);
  }
  return { sent: true, raw };
}
