import "server-only";
import { renderMailHtml } from "@/lib/mail/html";
import type { MailInput } from "@/types/mail";

export const INVITATION_TTL_DAYS = 7;
export const INVITATION_TTL_MS = INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000;

export function invitationLink(token: string, appUrl: string): URL {
  const url = new URL("/account/reset-password", appUrl);
  url.searchParams.set("token", token);
  return url;
}

export function invitationMail(input: { to: string; username: string; link: URL }): MailInput {
  const href = input.link.toString();
  const expiry = `This link expires in ${INVITATION_TTL_DAYS} days.`;
  return {
    to: input.to,
    subject: "You are invited to LLM Hub",
    text: `You now have an LLM Hub console account with the username ${input.username}.\n\nChoose your password:\n${href}\n\n${expiry} After choosing a password, sign in and set up two-factor sign-in.`,
    html: renderMailHtml({
      lang: "en",
      brand: "LLM Hub",
      title: "You are invited to LLM Hub",
      intro: `You now have an LLM Hub console account with the username ${input.username}. Use the button below to choose your password.`,
      action: { label: "Choose password", href },
      paragraphs: [`If the button does not work, open this link: ${href}`, "After choosing a password, sign in and set up two-factor sign-in."],
      footer: `${expiry} If you did not expect this invitation, ignore this e-mail.`,
    }),
  };
}
