import nodemailer from 'nodemailer';

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

export function createMailer(smtpUrl: string | undefined, from: string, log: (m: string) => void): Mailer {
  if (!smtpUrl) {
    return { send: async (to, subject) => log(`correo (sin SMTP configurado) → ${to}: ${subject}`) };
  }
  const transport = nodemailer.createTransport(smtpUrl);
  return {
    send: async (to, subject, text) => {
      await transport.sendMail({ from, to, subject, text });
    },
  };
}
