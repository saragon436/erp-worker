import nodemailer from 'nodemailer';

export interface MailAttachment {
  filename: string;
  content: Uint8Array;
  contentType: string;
}

export interface Mailer {
  send(to: string, subject: string, text: string, attachments?: MailAttachment[]): Promise<void>;
}

export function createMailer(smtpUrl: string | undefined, from: string, log: (m: string) => void): Mailer {
  if (!smtpUrl) {
    return { send: async (to, subject, _text, attachments) => log(`correo (sin SMTP configurado) → ${to}: ${subject}${attachments?.length ? ` · ${attachments.length} adjunto(s)` : ''}`) };
  }
  const transport = nodemailer.createTransport(smtpUrl);
  return {
    send: async (to, subject, text, attachments) => {
      await transport.sendMail({
        from, to, subject, text,
        attachments: attachments?.map((a) => ({ filename: a.filename, content: Buffer.from(a.content), contentType: a.contentType })),
      });
    },
  };
}
