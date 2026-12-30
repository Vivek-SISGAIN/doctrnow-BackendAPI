import nodemailer from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import fs from "fs";
import path from "path";

interface EmailAttachmentInput {
  filename: string;
  content?: string | Buffer;
  contentBase64?: string;
  contentType?: string;
}

export class EmailService {
  private transporter: nodemailer.Transporter;
  private otpTemplateCache: string | null = null;
  private prescriptionTemplateCache: string | null = null;

  constructor() {
    const host = process.env.SMTP_HOST || "smtp.ethereal.email";
    const port = Number(process.env.SMTP_PORT) || 587;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;

    const transportOptions: SMTPTransport.Options = {
      host,
      port,
      secure: port === 465,
      ...(user && pass ? { auth: { user, pass } } : {}),
    };

    this.transporter = nodemailer.createTransport(transportOptions);

    // Verify SMTP connectivity at startup
    this.transporter.verify((error, success) => {
      if (error) {
        console.error(`[EmailService] SMTP connection verification failed:`, error);
      } else {
        console.log(`[EmailService] SMTP server is ready to take our messages: ${success}`);
      }
    });
  }

  async sendEmail(
    to: string,
    subject: string,
    html: string,
    attachments: EmailAttachmentInput[] = [],
  ) {
    try {
      console.log(`[EmailService] Attempting to send email to ${to} with subject: ${subject}`);
      const info = await this.transporter.sendMail({
        from: `"DoctorNow" <${process.env.SMTP_EMAIL || "no-reply@doctornow.com"}>`,

        to,
        subject,
        html,
        attachments: attachments.map((attachment) => ({
          filename: attachment.filename,
          content: attachment.contentBase64
            ? Buffer.from(attachment.contentBase64, "base64")
            : attachment.content,
          contentType: attachment.contentType,
        })),
      });
      console.log(`[EmailService] Message sent successfully: %s`, info.messageId);
      return info;
    } catch (error: any) {
      console.error(`[EmailService] Error sending email to ${to}:`, {
        message: error.message,
        code: error.code,
        command: error.command,
        response: error.response,
        stack: error.stack,
      });
      throw error;
    }
  }

  private resolveTemplatePath(fileName: string) {
    const candidatePaths = [
      path.join(__dirname, "..", "templates", fileName),
      path.join(__dirname, "..", "..", "src", "templates", fileName), // For TS development
      path.join(process.cwd(), "src", "templates", fileName),
      path.join(process.cwd(), "dist", "templates", fileName), // For production/built code
      path.join(process.cwd(), "templates", fileName),
    ];

    console.log(`[EmailService] Resolving template: ${fileName}`);
    const templatePath = candidatePaths.find((candidate) => {
      const exists = fs.existsSync(candidate);
      if (exists) console.log(`[EmailService] Found template at: ${candidate}`);
      return exists;
    });

    if (!templatePath) {
      console.error(`[EmailService] Email template not found: ${fileName}. Searched in:`, candidatePaths);
      throw new Error(`Email template not found: ${fileName}`);
    }

    return templatePath;
  }

  private getOtpTemplate() {
    if (!this.otpTemplateCache) {
      const templatePath = this.resolveTemplatePath("otp-email.html");
      this.otpTemplateCache = fs.readFileSync(templatePath, "utf-8");
    }

    return this.otpTemplateCache;
  }

  private getPrescriptionTemplate() {
    if (!this.prescriptionTemplateCache) {
      const templatePath = this.resolveTemplatePath("prescription-email.html");
      this.prescriptionTemplateCache = fs.readFileSync(templatePath, "utf-8");
    }

    return this.prescriptionTemplateCache;
  }

  async sendOtpEmail(to: string, otp: string, userName = "User") {
    const template = this.getOtpTemplate();
    const htmlContent = template
      .replace(/\{\{OTP\}\}/g, otp)
      .replace(/\{\{USER_NAME\}\}/g, userName);

    return this.sendEmail(to, "Your DoctrNow Verification Code", htmlContent);
  }

  buildNotificationHtml(
    title: string,
    body: string,
    payload?: Record<string, unknown> | null,
  ): string {
    const escapeHtml = (str: unknown) =>
      String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const p = (payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
    const type = String(p.type || "").toUpperCase();

    const isPayment = type === "PAYMENT_DONE" || type === "REFUND_COMPLETED";
    const isRefund = type === "REFUND_COMPLETED";
    const isCancelled = type === "APPOINTMENT_CANCELLED" || type === "PROVIDER_NO_SHOW";
    const isWarning = type === "PAYMENT_REMINDER" || type === "APPOINTMENT_NO_SHOW";

    const badgeText = isRefund
      ? "REFUNDED"
      : isPayment
        ? "PAID"
        : isCancelled
          ? "CANCELLED"
          : isWarning
            ? "ACTION REQUIRED"
            : String(p.status || "NOTIFICATION").replace(/_/g, " ");

    const badgeColors = isRefund
      ? { bg: "#dbeafe", text: "#1d4ed8" }
      : isPayment
        ? { bg: "#dcfce7", text: "#15803d" }
        : isCancelled
          ? { bg: "#fee2e2", text: "#b91c1c" }
          : isWarning
            ? { bg: "#fef3c7", text: "#b45309" }
            : { bg: "#e0f2fe", text: "#0369a1" };

    const amountVal =
      p.amount !== undefined
        ? Number(p.amount)
        : p.refundedAmount !== undefined && Number(p.refundedAmount) > 0
          ? Number(p.refundedAmount)
          : p.patientShareAmount !== undefined
            ? Number(p.patientShareAmount)
            : null;
    const currency = String(p.currency || "AED").toUpperCase();

    const rows: Array<[string, string]> = [];
    const addRow = (label: string, value: unknown) => {
      if (value !== undefined && value !== null && String(value).trim() !== "") {
        rows.push([label, String(value)]);
      }
    };

    if (p.transactionId) addRow("Transaction / Receipt ID", p.transactionId);
    if (p.appointmentId) addRow("Appointment ID", p.appointmentId);
    if (p.verificationId) addRow("Verification ID", p.verificationId);
    if (p.patientName) addRow("Patient", p.patientName);
    if (p.doctorName) addRow("Doctor", `Dr. ${String(p.doctorName).replace(/^Dr\.\s*/i, "")}`);
    if (p.hospitalName) addRow("Hospital / Facility", p.hospitalName);
    if (p.consultationType) addRow("Consultation Type", String(p.consultationType).replace(/_/g, " "));
    if (p.appointmentTime) {
      const d = new Date(String(p.appointmentTime));
      addRow(
        "Scheduled Time",
        Number.isNaN(d.getTime())
          ? String(p.appointmentTime)
          : d.toLocaleString("en-AE", { dateStyle: "medium", timeStyle: "short" }),
      );
    }
    if (p.paymentMethod) addRow("Payment Method", p.paymentMethod);
    if (p.insurerName) addRow("Insurer", p.insurerName);
    if (p.memberCardId) addRow("Member Card", p.memberCardId);
    if (p.refundedAmount !== undefined && Number(p.refundedAmount) > 0) {
      addRow("Refund Amount", `${currency} ${Number(p.refundedAmount).toFixed(2)}`);
    }
    if (p.deductionAmount !== undefined && Number(p.deductionAmount) > 0) {
      addRow("Cancellation Fee", `${currency} ${Number(p.deductionAmount).toFixed(2)}`);
    }
    if (p.paidAt) {
      const d = new Date(String(p.paidAt));
      addRow("Date", Number.isNaN(d.getTime()) ? String(p.paidAt) : d.toLocaleString("en-AE", { dateStyle: "medium", timeStyle: "short" }));
    }

    const amountBanner =
      amountVal !== null && !Number.isNaN(amountVal)
        ? `<div style="margin:18px 0;padding:16px 20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;text-align:center;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;color:#64748b;text-transform:uppercase;">
              ${isRefund ? "Refunded Amount" : isPayment ? "Amount Paid" : "Amount"}
            </div>
            <div style="margin-top:4px;font-size:28px;font-weight:800;color:#0f172a;">
              ${escapeHtml(currency)} ${amountVal.toFixed(2)}
            </div>
          </div>`
        : "";

    const detailsTable =
      rows.length > 0
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">
            ${rows
              .map(
                ([label, val], idx) => `
              <tr style="background:${idx % 2 === 0 ? "#ffffff" : "#f8fafc"};">
                <td style="padding:10px 14px;font-size:13px;color:#64748b;border-bottom:1px solid #e2e8f0;width:42%;">${escapeHtml(label)}</td>
                <td style="padding:10px 14px;font-size:13px;font-weight:600;color:#0f172a;border-bottom:1px solid #e2e8f0;text-align:right;word-break:break-word;">${escapeHtml(val)}</td>
              </tr>`,
              )
              .join("")}
          </table>`
        : "";

    const receiptButton =
      typeof p.receiptUrl === "string" && p.receiptUrl.startsWith("http")
        ? `<div style="margin-top:20px;text-align:center;">
            <a href="${escapeHtml(p.receiptUrl)}" target="_blank" rel="noopener noreferrer"
               style="display:inline-block;padding:11px 22px;background:#0284c7;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;border-radius:8px;">
              View Official Receipt
            </a>
          </div>`
        : "";

    return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#1e293b;">
  <div style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 2px 8px rgba(15,23,42,0.05);">
    <div style="background:linear-gradient(135deg,#0284c7,#0369a1);padding:20px 24px;color:#ffffff;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td>
            <div style="font-size:20px;font-weight:800;letter-spacing:-0.01em;">DoctorNow</div>
            <div style="font-size:12px;opacity:0.85;margin-top:2px;">${isPayment ? "Payment &amp; Billing Receipt" : "Healthcare Notification"}</div>
          </td>
          <td style="text-align:right;vertical-align:middle;">
            <span style="display:inline-block;padding:5px 11px;border-radius:999px;font-size:11px;font-weight:700;background:${badgeColors.bg};color:${badgeColors.text};">
              ${escapeHtml(badgeText)}
            </span>
          </td>
        </tr>
      </table>
    </div>
    <div style="padding:24px;">
      <h3 style="margin:0 0 8px;font-size:18px;color:#0f172a;">${escapeHtml(title)}</h3>
      <p style="margin:0;font-size:14px;line-height:1.6;color:#475569;">${escapeHtml(body).replace(/\n/g, "<br/>")}</p>
      ${amountBanner}
      ${detailsTable}
      ${receiptButton}
    </div>
    <div style="padding:14px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;text-align:center;">
      This is an automated message from DoctorNow. Please keep this email for your records.
    </div>
  </div>
</body>
</html>`;
  }

  async sendPrescriptionEmail(params: {
    to: string;
    patientName?: string;
    doctorName?: string;
    facilityName?: string;
    rxId?: string;
    attachments?: EmailAttachmentInput[];
  }) {
    console.log(`[EmailService] Preparing prescription email for ${params.to} (Rx: ${params.rxId})`);
    const template = this.getPrescriptionTemplate();
    const htmlContent = template
      .replace(/\{\{PATIENT_NAME\}\}/g, params.patientName || "Patient")
      .replace(/\{\{DOCTOR_NAME\}\}/g, params.doctorName || "Your doctor")
      .replace(/\{\{FACILITY_NAME\}\}/g, params.facilityName || "DoctorNow Medical Center")
      .replace(/\{\{RX_ID\}\}/g, params.rxId || "Prescription");

    return this.sendEmail(
      params.to,
      `Your Prescription from ${params.facilityName || "DoctorNow"}`,
      htmlContent,
      params.attachments || [],
    );
  }
}

export const emailService = new EmailService();
