const nodemailer = require('nodemailer');
const TZ = 'Asia/Manila';
let transporter;
const tp = () => transporter || (transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === 'true',
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
}));

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const t12 = t => { const [h, m] = String(t).split(':').map(Number); return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM'); };
const dShort = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const dLong = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const stamp = t => t ? new Date(t).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';

/** r = a row from `requests` joined with rooms.description AS room_note. Returns true when the email was sent. */
async function sendDecisionEmail(r) {
  try {
    if (!process.env.SMTP_HOST) { console.warn('SMTP is not configured, email skipped.'); return false; }
    const ok = r.status === 'approved', ds = r.days, f0 = ds[0], multi = ds.length > 1;
    const same = ds.every(d => d.start === f0.start && d.end === f0.end);
    const dateTxt = multi ? dShort(ds[0].date) + ' to ' + dShort(ds[ds.length - 1].date) : dLong(ds[0].date);
    const time = same ? t12(f0.start) + ' - ' + t12(f0.end) + (multi ? ' (each day)' : '')
      : ds.map(d => dShort(d.date) + ': ' + t12(d.start) + ' - ' + t12(d.end)).join('\n');
    const rows = [
      ['Room', r.room_id + (r.room_note ? ' (' + r.room_note + ')' : '')],
      [multi ? 'Dates' : 'Date', dateTxt], [same ? 'Time' : 'Schedule', time], ['Purpose', r.why],
      ['Requested on', stamp(r.created_at)], [ok ? 'Approved on' : 'Disapproved on', stamp(r.decided_at)],
    ];
    const intro = ok ? 'We are pleased to inform you that your room reservation has been approved.' : 'We regret to inform you that your room reservation has been disapproved.';
    const sorry = 'We sincerely apologize for any inconvenience this may cause. You are welcome to check other available rooms or schedules and send a new request at your convenience. Thank you for your kind understanding.';
    const closing = ok ? 'Thank you,' : 'Sincerely,';
    const color = ok ? '#1F5443' : '#B3261E', soft = ok ? '#E1EFE9' : '#F9DEDC';
    const E = process.env;
    const sigHtml = E.SIGNATURE_HTML
      ? '<div style="margin-top:24px;font-size:13px;color:#17302A">' + E.SIGNATURE_HTML + '</div>'
      : '<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px"><tr><td style="border-left:4px solid #D4A233;padding-left:12px;font-family:Arial,sans-serif;font-size:13px;line-height:1.55;color:#17302A">' +
        '<b style="font-size:14px">' + esc(E.SIG_NAME || '') + '</b><br>' + esc(E.SIG_TITLE || '') + '<br><span style="color:#1F5443">' + esc(E.SIG_ORG || '') + '</span>' +
        (E.SIG_PHONE ? '<br>' + esc(E.SIG_PHONE) : '') + '</td></tr></table>';
    const sigText = E.SIGNATURE_HTML ? E.SIGNATURE_HTML.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim()
      : [E.SIG_NAME, E.SIG_TITLE, E.SIG_ORG, E.SIG_PHONE].filter(Boolean).join('\n');
    const text = 'Hi ' + r.who + ',\n\n' + intro + '\n\n' + rows.map(x => x[0] + ': ' + x[1]).join('\n') + '\n\n' +
      (ok ? 'Please leave the room tidy for the next group.' : 'Remarks: ' + (r.reason || '') + '\n\n' + sorry) + '\n\n' + closing + '\n' + sigText;
    const detail = rows.map((x, i) =>
      '<tr><td style="padding:10px 14px;width:130px;color:#576B63;font-size:13px;' + (i ? 'border-top:1px solid #D5E0DB;' : '') + '">' + x[0] + '</td>' +
      '<td style="padding:10px 14px;color:#17302A;font-size:14px;font-weight:bold;' + (i ? 'border-top:1px solid #D5E0DB;' : '') + '">' + esc(x[1]).replace(/\n/g, '<br>') + '</td></tr>').join('');
    const html = '<div style="background:#F8FAF8;padding:20px 10px;font-family:Arial,sans-serif">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;margin:0 auto;background:#ffffff;border:1px solid #D5E0DB;border-radius:12px;overflow:hidden">' +
      '<tr><td style="background:#1F5443;border-bottom:4px solid #D4A233;padding:16px 20px;color:#ffffff;font-size:18px;font-weight:bold">SJCDC Room Reservation</td></tr>' +
      '<tr><td style="padding:20px"><span style="display:inline-block;background:' + soft + ';color:' + color + ';font-weight:bold;font-size:12px;letter-spacing:.5px;padding:4px 12px;border-radius:99px">' + (ok ? 'APPROVED' : 'DISAPPROVED') + '</span>' +
      '<p style="font-size:15px;color:#17302A;margin:14px 0 4px">Hi ' + esc(r.who) + ',</p><p style="font-size:15px;color:#17302A;margin:0 0 16px">' + intro + '</p>' +
      '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border:1px solid #D5E0DB;border-radius:8px;border-collapse:separate;background:#F8FAF8">' + detail + '</table>' +
      (ok ? '<p style="font-size:14px;color:#17302A;margin:16px 0 0">Please leave the room tidy for the next group.</p>'
        : '<div style="margin-top:16px;background:' + soft + ';border-radius:8px;padding:12px 14px;color:#17302A;font-size:14px"><b>Remarks</b><br>' + esc(r.reason || '') + '</div><p style="font-size:14px;color:#17302A;margin:14px 0 0">' + esc(sorry) + '</p>') +
      '<p style="font-size:14px;color:#17302A;margin:20px 0 0">' + closing + '</p>' + sigHtml + '</td></tr></table></div>';
    await tp().sendMail({
      from: E.MAIL_FROM || E.SMTP_USER, to: r.contact, cc: r.cc && r.cc.length ? r.cc : undefined,
      subject: 'ROOM RESERVATION ' + (ok ? 'APPROVED' : 'DISAPPROVED') + ' - ROOM ' + r.room_id, text, html,
    });
    return true;
  } catch (e) {
    console.error('Email failed:', e.message);
    return false;
  }
}

const smtpReady = () => !!process.env.SMTP_HOST || process.env.DEV_LOG_CODES === 'true';

/** Sends the 6-digit code used to confirm an email address or reset a password. */
async function sendCodeEmail(to, name, code, purpose) {
  try {
    if (process.env.DEV_LOG_CODES === 'true') { console.log('[DEV ONLY] code for ' + to + ': ' + code); return true; } // local testing only, never in production
    if (!process.env.SMTP_HOST) return false;
    const reset = purpose === 'reset';
    const title = reset ? 'Reset your password' : 'Confirm your email';
    const line = reset ? 'Use this code to choose a new password.' : 'Use this code to finish creating your account.';
    const html = '<div style="background:#F8FAF8;padding:20px 10px;font-family:Arial,sans-serif"><table role="presentation" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;margin:0 auto;background:#fff;border:1px solid #D5E0DB;border-radius:12px;overflow:hidden">' +
      '<tr><td style="background:#1F5443;border-bottom:4px solid #D4A233;padding:16px 20px;color:#fff;font-size:18px;font-weight:bold">SJCDC Room Reservation</td></tr>' +
      '<tr><td style="padding:20px;color:#17302A;font-size:15px"><p style="margin:0 0 8px">Hi ' + esc(name) + ',</p><p style="margin:0 0 14px">' + line + '</p>' +
      '<p style="font-size:30px;letter-spacing:8px;font-weight:bold;color:#1F5443;margin:0 0 14px">' + esc(code) + '</p>' +
      '<p style="margin:0;font-size:13px;color:#576B63">The code expires in 15 minutes. If you did not ask for it, you can ignore this email.</p></td></tr></table></div>';
    await tp().sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject: 'SJCDC Room Reservation: ' + title + ' (' + code + ')', text: line + '\n\nCode: ' + code + '\n\nThe code expires in 15 minutes.', html });
    return true;
  } catch (e) {
    console.error('Code email failed:', e.message);
    return false;
  }
}
module.exports = { sendDecisionEmail, sendCodeEmail, smtpReady };
