const SECRET = __SECRET__;
const DEFAULT_SHEET = 'Via';

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function findRow(data, stt) {
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0] ?? '').trim() === String(stt)) return i;
  }
  return -1;
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');
    if (body.secret !== SECRET) return json({ok: false, error: 'unauthorized'});

    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(String(body.sheet || DEFAULT_SHEET).trim());
    if (!sh) return json({ok: false, error: 'sheet_not_found'});
    if (body.action === 'ping') return json({ok: true, sheet: sh.getName(), rows: sh.getLastRow()});

    lock.waitLock(15000);
    const data = sh.getDataRange().getValues();
    const results = [];

    // post-reel: Via!B = Đang làm
    if (!body.action || body.action === 'update') {
      const updates = Array.isArray(body.updates) ? body.updates : [];
      if (!updates.length) return json({ok: false, error: 'no_updates'});
      for (const item of updates) {
        const stt = String(item.stt ?? '').trim();
        const expected = String(item.expectedStatus ?? 'Chưa làm').trim();
        const next = String(item.status ?? 'Đang làm').trim();
        const rowIndex = findRow(data, stt);
        if (rowIndex < 0) { results.push({stt, ok: false, error: 'row_not_found'}); continue; }
        const current = String(data[rowIndex][1] ?? '').trim();
        if (current !== expected) { results.push({stt, ok: false, error: 'status_mismatch', current, row: rowIndex + 1}); continue; }
        sh.getRange(rowIndex + 1, 2).setValue(next); // cột B: Status
        data[rowIndex][1] = next;
        results.push({stt, ok: true, row: rowIndex + 1, status: next});
      }
      return json({ok: results.every(r => r.ok), results});
    }

    // auto-link: Story!K = Link Mới
    if (body.action === 'update_links') {
      const links = Array.isArray(body.links) ? body.links : [];
      if (!links.length) return json({ok: false, error: 'no_links'});
      for (const item of links) {
        const stt = String(item.stt ?? '').trim();
        const link = String(item.link ?? '').trim();
        if (!/^https?:\/\//i.test(link)) { results.push({stt, ok: false, error: 'invalid_link'}); continue; }
        const rowIndex = findRow(data, stt);
        if (rowIndex < 0) { results.push({stt, ok: false, error: 'row_not_found'}); continue; }
        const currentLink = String(data[rowIndex][10] ?? '').trim();
        if (currentLink) { results.push({stt, ok: false, error: 'link_present', current: currentLink, row: rowIndex + 1}); continue; }
        sh.getRange(rowIndex + 1, 11).setValue(link); // cột K: Link Mới
        data[rowIndex][10] = link;
        results.push({stt, ok: true, row: rowIndex + 1, link});
      }
      return json({ok: results.every(r => r.ok), results});
    }

    return json({ok: false, error: 'unknown_action'});
  } catch (err) {
    return json({ok: false, error: String(err)});
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}
