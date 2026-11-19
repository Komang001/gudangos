/**
 * Bantuan untuk skrip uji & seed: menyusun bukti scan yang sekarang diwajibkan
 * server pada penerimaan dan putaway.
 *
 * Kenapa dipusatkan: aturan scan berubah di satu tempat (server), dan semua skrip
 * mengikuti dari dokumen yang sama — bukan menebak kode bin atau nama field.
 */

/**
 * Konfirmasi penerimaan lengkap dengan bukti scan (dock + barang + nomor seri).
 *
 * @param fetchJson (method, path, token, body) => Promise<{ status, json }>
 */
export async function confirmReceiptScanned(fetchJson, token, receiptId) {
  const res = await fetchJson('GET', `/api/v1/receipts/${receiptId}`, token);
  const doc = res.json;
  if (!doc || !Array.isArray(doc.lines)) {
    throw new Error(`dokumen penerimaan ${receiptId} tidak terbaca: ${JSON.stringify(res.json)}`);
  }
  const body = {
    scanned_location: doc.dock_code ?? undefined,
    lines: doc.lines
      .filter((l) => Number(l.qty_received) > 0)
      .map((l) => ({
        line_id: l.id,
        scanned_item: l.sku,
        ...(Array.isArray(l.serials) && l.serials.length ? { scanned_serials: l.serials } : {}),
      })),
  };
  return fetchJson('POST', `/api/v1/receipts/${receiptId}/confirm`, token, body);
}

/** Bukti scan putaway: barang yang ditaruh dan bin tujuannya. */
export function putawayScan(task, toCode) {
  return {
    scanned_item: task.sku,
    scanned_to_location: toCode ?? task.to_location,
  };
}
