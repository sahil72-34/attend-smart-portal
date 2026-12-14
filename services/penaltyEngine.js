const { get, insert } = require('../db');
const { createNotification } = require('./notifier');

/**
 * Applies the 3-tier progressive warning & penalty WhatsApp policy:
 *  - 1st violation: Waived (₹0) + 1st Warning WhatsApp message (Warning 1/2).
 *  - 2nd violation: Pending review + 2nd Final Warning WhatsApp message (Warning 2/2).
 *  - 3rd+ violation (or 3x Late): Pending review + Pay Penalty WhatsApp notice from company number.
 */
async function recordTieredPenaltyAndNotify({
  employee,
  category,
  referenceType,
  referenceId,
  violationDate,
  baseAmount,
  reason,
  settings,
  forcePenalty = false
}) {
  const empCode = employee.emp_code;
  const currency = settings?.currency_symbol || '₹';
  const companyName = settings?.company_name || 'AttendX';
  const companyWa = settings?.company_whatsapp_number || '9104630598';
  const threshold = Number(settings?.repeat_violation_threshold || 3);

  // Count prior violations for this category
  const priorCategoryRow = await get(
    `SELECT COUNT(*) AS cnt FROM penalties WHERE employee_code = ? AND category = ?`,
    [empCode, category]
  );
  const repeatCount = Number(priorCategoryRow?.cnt || 0) + 1;
  const isRepeatOffender = (repeatCount >= threshold || forcePenalty) ? 1 : 0;

  const autoWaiveFirst = settings?.auto_waive_first_penalty !== undefined
    ? Boolean(Number(settings.auto_waive_first_penalty))
    : true;
  const waOnSecond = settings?.whatsapp_on_second_penalty !== undefined
    ? Boolean(Number(settings.whatsapp_on_second_penalty))
    : true;
  const waOnThird = settings?.whatsapp_on_third_penalty !== undefined
    ? Boolean(Number(settings.whatsapp_on_third_penalty))
    : true;

  let status = 'pending';
  let adjustedAmount = null;
  let tierAction = 'pending_review';
  let adminNotes = '';
  let reviewedBy = null;
  let reviewedAt = null;
  let whatsappDispatched = 0;
  let whatsappMessage = '';

  const categoryLabel = category === 'late'
    ? 'Late Coming'
    : category === 'helmet'
      ? 'Helmet Violation'
      : category === 'seatbelt'
        ? 'Seat Belt Violation'
        : 'Policy Violation';

  if (!forcePenalty && repeatCount === 1 && autoWaiveFirst) {
    // 1st violation: automatically waived (₹0) + 1st Warning WhatsApp message
    status = 'waived';
    adjustedAmount = 0;
    tierAction = 'auto_waived_1st';
    adminNotes = '1st time violation automatically waived (Warning 1/2 Sent).';
    reviewedBy = 'auto-policy';
    reviewedAt = new Date().toISOString();
    whatsappDispatched = 1;
    whatsappMessage =
      `[${companyName} Warning 1/2 | Company WhatsApp: ${companyWa}]\n` +
      `Hello ${employee.name} (ID: ${empCode}),\n` +
      `This is your 1st WARNING for ${categoryLabel} (${violationDate}).\n` +
      `Details: ${reason}.\n` +
      `Is baar aapki penalty maaf (₹0) hai, lekin kripya dhyan rakhein — 2nd warning ke baad 3rd baar me ${currency}${baseAmount} penalty pay karni hogi.`;
  } else if (!forcePenalty && repeatCount === 2) {
    // 2nd violation: Final Warning WhatsApp alert (Warning 2/2)
    status = 'pending';
    tierAction = 'whatsapp_warning_2nd';
    whatsappDispatched = waOnSecond ? 1 : 0;
    whatsappMessage =
      `[${companyName} Final Warning 2/2 | Company WhatsApp: ${companyWa}]\n` +
      `Hello ${employee.name} (ID: ${empCode}),\n` +
      `This is your 2nd & FINAL WARNING for ${categoryLabel} (${violationDate}).\n` +
      `Details: ${reason}.\n` +
      `Aapki 1st galti maaf hui thi. Yeh aakhri warning hai — 3rd baar me sidha ${currency}${baseAmount} penalty pay karni hogi!`;
  } else {
    // 3rd+ violation (or forced penalty): Pay penalty WhatsApp notice from company number
    status = 'pending';
    tierAction = 'whatsapp_pay_3rd';
    whatsappDispatched = waOnThird ? 1 : 0;
    whatsappMessage =
      `[${companyName} Penalty Notice | Company WhatsApp: ${companyWa}]\n` +
      `Hello ${employee.name} (ID: ${empCode}),\n` +
      `You have reached ${repeatCount} ${categoryLabel} occurrences (${violationDate}).\n` +
      `Details: ${reason}.\n` +
      `Payable Penalty Amount: ${currency}${baseAmount}. Please pay/settle this penalty with HR (Company Contact: ${companyWa}).`;
  }

  const ins = await insert(
    `INSERT INTO penalties (
      employee_code, category, reference_type, reference_id, violation_date,
      amount, adjusted_amount, status, repeat_count, is_repeat_offender,
      tier_action, whatsapp_dispatched, whatsapp_message, reason, admin_notes, reviewed_by, reviewed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      empCode,
      category,
      referenceType,
      referenceId,
      violationDate,
      Number(baseAmount || 0),
      adjustedAmount,
      status,
      repeatCount,
      isRepeatOffender,
      tierAction,
      whatsappDispatched,
      whatsappMessage,
      reason,
      adminNotes,
      reviewedBy,
      reviewedAt
    ]
  );

  const penalty = await get('SELECT * FROM penalties WHERE id = ?', [ins.id]);

  // Dispatch in-app + WhatsApp notifications to Employee and HR/Admin
  if (tierAction === 'auto_waived_1st') {
    await createNotification({
      employeeCode: empCode,
      type: `${category}_1st_waived`,
      title: `1st ${categoryLabel} Warning (Waived)`,
      message: `1st Warning (1/2): ${reason}. Penalty waived (₹0) — 3rd strike will incur ${currency}${baseAmount}.`,
      severity: 'warning',
      sendWhatsApp: true,
      recipientPhone: employee.phone,
      whatsappText: whatsappMessage
    });
    await createNotification({
      targetRole: 'hr',
      employeeCode: empCode,
      type: `${category}_1st_waived_hr`,
      title: `1st Warning Sent: ${employee.name} (${empCode})`,
      message: `${employee.name} (${empCode}) received 1st ${categoryLabel} Warning (Waived, WhatsApp ready).`,
      severity: 'info'
    });
  } else if (tierAction === 'whatsapp_warning_2nd') {
    await createNotification({
      employeeCode: empCode,
      type: `${category}_2nd_whatsapp`,
      title: `2nd ${categoryLabel} — WhatsApp Warning`,
      message: `2nd ${categoryLabel} recorded (${reason}). WhatsApp warning triggered from company no. ${companyWa}.`,
      severity: 'warning',
      sendWhatsApp: waOnSecond,
      recipientPhone: employee.phone,
      whatsappText: whatsappMessage
    });
    await createNotification({
      targetRole: 'hr',
      employeeCode: empCode,
      type: `${category}_2nd_hr_alert`,
      title: `2nd ${categoryLabel} Alert: ${employee.name} (${empCode})`,
      message: `${employee.name} reached 2nd ${categoryLabel}. WhatsApp warning queued from ${companyWa}. Pending HR review.`,
      severity: 'warning'
    });
  } else {
    await createNotification({
      employeeCode: empCode,
      type: category === 'late' ? 'late_3rd_pay_whatsapp' : `${category}_3rd_pay_whatsapp`,
      title: `Pay Penalty Notice (${repeatCount}x ${categoryLabel})`,
      message: `${repeatCount}x ${categoryLabel} recorded! Penalty ${currency}${baseAmount} payable. WhatsApp notice triggered from company no. ${companyWa}.`,
      severity: 'danger',
      sendWhatsApp: waOnThird,
      recipientPhone: employee.phone,
      whatsappText: whatsappMessage
    });
    await createNotification({
      targetRole: 'hr',
      employeeCode: empCode,
      type: `${category}_3rd_hr_alert`,
      title: `3rd+ Violation / Pay Penalty: ${employee.name} (${empCode})`,
      message: `${employee.name} reached ${repeatCount}x ${categoryLabel} (${currency}${baseAmount}). WhatsApp pay-penalty alert triggered from ${companyWa}. HR approval ready.`,
      severity: 'danger'
    });
  }

  return penalty;
}

module.exports = { recordTieredPenaltyAndNotify };
