import { randomUUID } from "node:crypto";
import { db } from "../../prisma/db.js";
import { withTenant } from "../../prisma/tenant.js";
import { register } from "../auth/controller.js";
import { afterEach, describe, expect, it } from "vitest";
import { sendNotification, type NotificationRequest } from "./notifications.js";

const request: NotificationRequest = {
  channel: "in_app",
  targetType: "team",
  targetId: "primary-on-call",
  incidentId: 10,
  severity: "sev1",
  title: "Checkout outage",
  description: "Payment requests are failing",
  step: 0,
};

const originalEmailEndpoint = process.env.NOTIFICATION_EMAIL_WEBHOOK_URL;
const originalSmtpHost = process.env.SMTP_HOST;
const originalSmtpFrom = process.env.SMTP_FROM;
const originalMailFrom = process.env.MAIL_FROM;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalEmailEndpoint === undefined)
    delete process.env.NOTIFICATION_EMAIL_WEBHOOK_URL;
  else process.env.NOTIFICATION_EMAIL_WEBHOOK_URL = originalEmailEndpoint;
  if (originalSmtpHost === undefined) delete process.env.SMTP_HOST;
  else process.env.SMTP_HOST = originalSmtpHost;
  if (originalSmtpFrom === undefined) delete process.env.SMTP_FROM;
  else process.env.SMTP_FROM = originalSmtpFrom;
  if (originalMailFrom === undefined) delete process.env.MAIL_FROM;
  else process.env.MAIL_FROM = originalMailFrom;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe("sendNotification", () => {
  it("delivers in-app notifications without external configuration", async () => {
    const { user } = await register({
      email: `notify-${randomUUID()}@example.com`,
      password: "SecurePassword123!",
      companyName: "Notify test",
    });
    try {
      const target = { companyId: user.companyId, userId: user.id };
      await expect(sendNotification({
        ...request, companyId: user.companyId, targetType: "user", targetId: String(user.id),
      })).resolves.toEqual({ delivered: true });
      expect(await db.orm.public.Notification.where({ ...target, type: "incident.escalated" }).first()).toBeTruthy();
    } finally {
      await withTenant(user.orgId, tx => tx.orm.public.Organization.where({ id: user.orgId }).delete());
      await db.orm.public.Company.where({ id: user.companyId }).delete();
    }
  });

  it("refuses in-app delivery without company scope", async () => {
    await expect(sendNotification(request)).resolves.toEqual({ delivered: false, error: "Missing company" });
  });

  it("reports missing email adapter configuration", async () => {
    delete process.env.NOTIFICATION_EMAIL_WEBHOOK_URL;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM;
    delete process.env.MAIL_FROM;
    await expect(
      sendNotification({ ...request, channel: "email" }),
    ).resolves.toEqual({
      delivered: false,
      error: "SMTP email is not configured",
    });
  });

  it("rejects invalid webhook targets", async () => {
    await expect(
      sendNotification({
        ...request,
        channel: "webhook",
        targetId: "file:///secret",
      }),
    ).resolves.toEqual({
      delivered: false,
      error: "Webhook notification endpoint must use HTTP or HTTPS",
    });
  });
});
