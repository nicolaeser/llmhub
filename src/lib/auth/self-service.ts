import "server-only";
import { env } from "@/lib/env";
import { platformSsoOnly } from "@/lib/auth/identity-providers";
import { getEnterprise } from "@/lib/settings/enterprise";

export async function registrationEnabled(): Promise<boolean> {
  const enterprise = await getEnterprise();
  return enterprise.registration_enabled === true && !(await platformSsoOnly());
}

export function passwordResetEnabled(): boolean {
  return Boolean(env.SMTP_URL);
}
