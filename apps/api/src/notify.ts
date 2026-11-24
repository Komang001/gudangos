/**
 * Notifikasi ke operator (Telegram) untuk kejadian yang tidak boleh dibiarkan
 * tanpa ada yang tahu: backup gagal, API mati.
 *
 * Sengaja opsional: kalau TELEGRAM_BOT_TOKEN / ALERT_CHAT_ID tidak diisi, fungsi
 * ini tidak melakukan apa pun selain menulis log. Aplikasi tetap jalan tanpa
 * internet — alarm adalah lapisan tambahan, bukan ketergantungan.
 */
export async function notifyOps(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.ALERT_CHAT_ID;
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `[GudangOS] ${text}`,
        disable_web_page_preview: true,
      }),
    });
  } catch (err) {
    console.warn('[notify] gagal mengirim alarm:', (err as Error).message);
  }
}
