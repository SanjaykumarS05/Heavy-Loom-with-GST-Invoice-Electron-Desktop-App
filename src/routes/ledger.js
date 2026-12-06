const express = require('express');
const db = require('../db');
const {
  formatDateDMY,
  todayYMD,
  formatTimestampDMYHM,
  numberFormat,
  wantsJson,
  buildCsvContent,
  sendCsvDownload,
  ensureUserSetting,
  findBlockingRelations,
} = require('../helpers');

function buildPaginator(items, req, perPage) {
  const total = items.length;
  const currentPage = Math.max(1, parseInt(req.query.page, 10) || 1);
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  const offset = (currentPage - 1) * perPage;
  const pageItems = items.slice(offset, offset + perPage);

  const makeUrl = (p) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query || {})) {
      if (k !== 'page' && v !== undefined && v !== '') params.set(k, v);
    }
    params.set('page', String(p));
    return `${req.path}?${params.toString()}`;
  };

  const urlRange = [];
  for (let p = 1; p <= lastPage; p++) {
    urlRange.push({ page: p, url: makeUrl(p) });
  }

  return {
    data: pageItems,
    total,
    per_page: perPage,
    current_page: currentPage,
    last_page: lastPage,
    first_item: total === 0 ? 0 : offset + 1,
    last_item: Math.min(offset + perPage, total),
    has_pages: lastPage > 1,
    on_first_page: currentPage <= 1,
    has_more_pages: currentPage < lastPage,
    previous_page_url: currentPage > 1 ? makeUrl(currentPage - 1) : null,
    next_page_url: currentPage < lastPage ? makeUrl(currentPage + 1) : null,
    url_range: urlRange,
  };
}

function createLedgerRouter() {
  const router = express.Router();

  // ==================== STOCK REGISTER ====================
  router.get('/stock-register', (req, res) => {
    const userId = req.authUser.id;
    const workers = db.all('SELECT * FROM workers WHERE user_id = ? ORDER BY name ASC', [userId]);
    const workerMap = new Map(workers.map((w) => [w.id, w]));

    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.worker_id && String(req.query.worker_id).trim() !== '') {
      where.push('worker_id = ?');
      params.push(Number(req.query.worker_id));
    }
    if (req.query.type && ['in', 'out'].includes(req.query.type)) {
      where.push('type = ?');
      params.push(req.query.type);
    }
    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(entry_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(entry_date) <= date(?)');
      params.push(req.query.to_date);
    }

    let allEntries = db.all(
      `SELECT * FROM stock_registers WHERE ${where.join(' AND ')} ORDER BY entry_date ASC, id ASC`,
      params
    );

    allEntries = allEntries.map((e) => ({
      ...e,
      worker: e.worker_id ? workerMap.get(e.worker_id) || null : null,
    }));

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = String(req.query.search).trim().toLowerCase();
      allEntries = allEntries.filter(
        (e) =>
          String(e.item_name || '').toLowerCase().includes(s) ||
          String(e.details || '').toLowerCase().includes(s) ||
          String(e.conversion_notes || '').toLowerCase().includes(s) ||
          String(e.worker ? e.worker.name : '').toLowerCase().includes(s)
      );
    }

    const runningBalances = {};
    let totalQtyIn = 0;
    let totalQtyOut = 0;
    let totalCones = 0;

    for (const entry of allEntries) {
      const itemName = entry.item_name;
      if (runningBalances[itemName] === undefined) runningBalances[itemName] = 0;
      if (entry.type === 'in') {
        runningBalances[itemName] += Number(entry.qty_in) || 0;
        const rawDetails = String(entry.details ?? '0');
        const parsedCones = parseFloat(rawDetails.replace(/[^0-9.]/g, '')) || 0;
        totalCones += parsedCones;
      } else {
        runningBalances[itemName] -= Number(entry.qty_out) || 0;
      }
      entry.calc_balance = Math.abs(runningBalances[itemName]);
      totalQtyIn += Number(entry.qty_in) || 0;
      totalQtyOut += Number(entry.qty_out) || 0;
    }

    const currentBalance = Math.abs(totalQtyIn - totalQtyOut);
    const distinctItems = db
      .all('SELECT DISTINCT item_name FROM stock_registers WHERE user_id = ?', [userId])
      .map((r) => r.item_name);

    const sortedEntries = [...allEntries].sort((a, b) => {
      if (a.entry_date !== b.entry_date) return a.entry_date < b.entry_date ? 1 : -1;
      return b.id - a.id;
    });

    if (req.query.export) {
      const exportType = String(req.query.export).toLowerCase();
      if (exportType === 'csv' || exportType === 'excel') {
        const filename = `Stock_Register_${formatTimestampDMYHM()}.csv`;
        const csv = buildCsvContent(
          [
            'Date',
            'Worker Name',
            'Item / Quality',
            'Cone Count (Details)',
            'Material Given to Worker (kg)',
            'Material Received from Worker (kg)',
            'Balance with Worker (kg)',
            'Conversion / Notes',
          ],
          sortedEntries.map((e) => [
            formatDateDMY(e.entry_date),
            e.worker ? e.worker.name : 'All Workers',
            e.item_name,
            e.details ?? '-',
            e.qty_in > 0 ? numberFormat(e.qty_in, 3) : '-',
            e.qty_out > 0 ? numberFormat(e.qty_out, 3) : '-',
            numberFormat(Math.abs(e.calc_balance || 0), 3),
            e.conversion_notes ?? '-',
          ]),
          [
            'ALL-TIME OVERALL TOTALS',
            '',
            '',
            `${numberFormat(totalCones, 0)} Cones`,
            `${numberFormat(totalQtyIn, 3)} kg`,
            `${numberFormat(totalQtyOut, 3)} kg`,
            `${numberFormat(Math.abs(currentBalance), 3)} kg`,
            '',
          ]
        );
        res.setHeader('Content-Type', 'text/csv; charset=UTF-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(csv);
      }

      const exportEntries = sortedEntries.map((e) => ({
        date: formatDateDMY(e.entry_date),
        worker_name: e.worker ? e.worker.name : 'All Workers',
        item_name: e.item_name,
        details: e.details ?? '-',
        qty_in: e.qty_in > 0 ? numberFormat(e.qty_in, 3) : '-',
        qty_out: e.qty_out > 0 ? numberFormat(e.qty_out, 3) : '-',
        calc_balance: numberFormat(Math.abs(e.calc_balance || 0), 3),
        notes: e.conversion_notes ?? '-',
      }));

      return res.json({
        success: true,
        entries: exportEntries,
        totals: {
          total_given: numberFormat(totalQtyIn, 3),
          total_received: numberFormat(totalQtyOut, 3),
          balance: numberFormat(Math.abs(currentBalance), 3),
          total_cones: numberFormat(totalCones, 0),
        },
      });
    }

    const entries = buildPaginator(sortedEntries, req, 15);
    if (wantsJson(req)) {
      return res.json({
        success: true,
        entries,
        totals: {
          qty_in: numberFormat(totalQtyIn, 3, ''),
          qty_out: numberFormat(totalQtyOut, 3, ''),
          balance: numberFormat(currentBalance, 3, ''),
          total_cones: totalCones,
          count: sortedEntries.length,
        },
      });
    }

    res.render('stock_register/index', {
      currentNav: 'stock-register',
      entries,
      totalQtyIn,
      totalQtyOut,
      currentBalance,
      totalCones,
      distinctItems,
      workers,
      query: req.query,
      today: todayYMD(),
    });
  });

  router.post('/api/stock-register', (req, res) => {
    const body = req.body || {};
    const entryDate = String(body.entry_date || '').trim();
    const itemName = String(body.item_name || '').trim();
    const type = String(body.type || '').trim();
    const qty = parseFloat(body.quantity);

    if (!entryDate || !itemName || !['in', 'out'].includes(type) || Number.isNaN(qty) || qty < 0.001) {
      return res.status(422).json({ success: false, message: 'Invalid stock register entry fields.' });
    }

    const ts = db.nowIso();
    const workerId = body.worker_id ? Number(body.worker_id) : null;
    const details = body.details !== undefined && body.details !== null && body.details !== '' ? String(body.details) : null;

    const ins = db.run(
      `INSERT INTO stock_registers (user_id, worker_id, entry_date, item_name, type, details, qty_in, qty_out, conversion_notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.authUser.id,
        workerId,
        entryDate,
        itemName,
        type,
        details,
        type === 'in' ? qty : 0,
        type === 'out' ? qty : 0,
        body.conversion_notes || null,
        ts,
        ts,
      ]
    );

    const entry = db.get('SELECT * FROM stock_registers WHERE id = ?', [ins.lastInsertRowid]);
    res.json({ success: true, message: 'Stock register entry added successfully!', entry });
  });

  router.put('/api/stock-register/:id', (req, res) => {
    const existing = db.get('SELECT * FROM stock_registers WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Stock entry not found' });

    const body = req.body || {};
    const entryDate = String(body.entry_date || '').trim();
    const itemName = String(body.item_name || '').trim();
    const type = String(body.type || '').trim();
    const qty = parseFloat(body.quantity);

    if (!entryDate || !itemName || !['in', 'out'].includes(type) || Number.isNaN(qty) || qty < 0.001) {
      return res.status(422).json({ success: false, message: 'Invalid stock register entry fields.' });
    }

    const workerId = body.worker_id ? Number(body.worker_id) : null;
    const details = body.details !== undefined && body.details !== null && body.details !== '' ? String(body.details) : null;

    db.run(
      `UPDATE stock_registers SET worker_id = ?, entry_date = ?, item_name = ?, type = ?, details = ?, qty_in = ?, qty_out = ?, conversion_notes = ?, updated_at = ? WHERE id = ?`,
      [
        workerId,
        entryDate,
        itemName,
        type,
        details,
        type === 'in' ? qty : 0,
        type === 'out' ? qty : 0,
        body.conversion_notes || null,
        db.nowIso(),
        existing.id,
      ]
    );

    const entry = db.get('SELECT * FROM stock_registers WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Stock entry updated successfully.', entry });
  });

  router.delete('/api/stock-register/:id', (req, res) => {
    const existing = db.get('SELECT * FROM stock_registers WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Stock entry not found' });
    db.run('DELETE FROM stock_registers WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Stock entry deleted successfully.' });
  });

  // ==================== LOOMS ====================
  router.get('/looms', (req, res) => {
    const userId = req.authUser.id;
    const workers = db.all('SELECT * FROM workers WHERE user_id = ? ORDER BY name ASC', [userId]);
    const workerMap = new Map(workers.map((w) => [w.id, w]));

    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.worker_id && String(req.query.worker_id).trim() !== '') {
      where.push('worker_id = ?');
      params.push(Number(req.query.worker_id));
    }
    if (req.query.type && ['in', 'out'].includes(req.query.type)) {
      where.push('type = ?');
      params.push(req.query.type);
    }
    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(entry_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(entry_date) <= date(?)');
      params.push(req.query.to_date);
    }

    let allEntries = db.all(
      `SELECT * FROM looms WHERE ${where.join(' AND ')} ORDER BY entry_date ASC, id ASC`,
      params
    );

    allEntries = allEntries.map((e) => ({
      ...e,
      worker: e.worker_id ? workerMap.get(e.worker_id) || null : null,
    }));

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = String(req.query.search).trim().toLowerCase();
      allEntries = allEntries.filter(
        (e) =>
          String(e.details || '').toLowerCase().includes(s) ||
          String(e.notes || '').toLowerCase().includes(s) ||
          String(e.worker ? e.worker.name : '').toLowerCase().includes(s)
      );
    }

    let runningBalance = 0;
    let totalQtyIn = 0;
    let totalQtyOut = 0;

    for (const entry of allEntries) {
      if (entry.type === 'in') {
        runningBalance += Number(entry.qty_in) || 0;
      } else {
        runningBalance -= Number(entry.qty_out) || 0;
      }
      entry.calc_balance = Math.abs(runningBalance);
      totalQtyIn += Number(entry.qty_in) || 0;
      totalQtyOut += Number(entry.qty_out) || 0;
    }

    const currentBalance = Math.abs(totalQtyIn - totalQtyOut);
    const sortedEntries = [...allEntries].sort((a, b) => {
      if (a.entry_date !== b.entry_date) return a.entry_date < b.entry_date ? 1 : -1;
      return b.id - a.id;
    });

    if (req.query.export) {
      const exportType = String(req.query.export).toLowerCase();
      if (exportType === 'csv' || exportType === 'excel') {
        const filename = `Heavy_Looms_${formatTimestampDMYHM()}.csv`;
        const csv = buildCsvContent(
          [
            'Date',
            'Worker Name',
            'Calculation',
            'Given to Loom (m)',
            'Cloth Received from Worker (m)',
            'Remaining Warp Balance (m)',
            'Notes / Remarks',
          ],
          sortedEntries.map((e) => [
            formatDateDMY(e.entry_date),
            e.worker ? e.worker.name : 'All Workers',
            e.details ?? '-',
            e.qty_in > 0 ? numberFormat(e.qty_in, 3) : '-',
            e.qty_out > 0 ? numberFormat(e.qty_out, 3) : '-',
            numberFormat(Math.abs(e.calc_balance || 0), 3),
            e.notes ?? '-',
          ]),
          [
            'ALL-TIME OVERALL TOTALS',
            '',
            '',
            `${numberFormat(totalQtyIn, 3)} m`,
            `${numberFormat(totalQtyOut, 3)} m`,
            `${numberFormat(Math.abs(currentBalance), 3)} m`,
            '',
          ]
        );
        res.setHeader('Content-Type', 'text/csv; charset=UTF-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(csv);
      }

      const exportEntries = sortedEntries.map((e) => ({
        date: formatDateDMY(e.entry_date),
        worker_name: e.worker ? e.worker.name : 'All Workers',
        details: e.details ?? '-',
        qty_in: e.qty_in > 0 ? numberFormat(e.qty_in, 3) : '-',
        qty_out: e.qty_out > 0 ? numberFormat(e.qty_out, 3) : '-',
        calc_balance: numberFormat(Math.abs(e.calc_balance || 0), 3),
        notes: e.notes ?? '-',
      }));

      return res.json({
        success: true,
        entries: exportEntries,
        totals: {
          total_given: numberFormat(totalQtyIn, 3),
          total_received: numberFormat(totalQtyOut, 3),
          balance: numberFormat(Math.abs(currentBalance), 3),
        },
      });
    }

    const entries = buildPaginator(sortedEntries, req, 15);
    if (wantsJson(req)) {
      return res.json({
        success: true,
        entries,
        totals: {
          qty_in: numberFormat(totalQtyIn, 3, ''),
          qty_out: numberFormat(totalQtyOut, 3, ''),
          balance: numberFormat(currentBalance, 3, ''),
          count: sortedEntries.length,
        },
      });
    }

    res.render('looms/index', {
      currentNav: 'looms',
      entries,
      totalQtyIn,
      totalQtyOut,
      currentBalance,
      workers,
      query: req.query,
      today: todayYMD(),
    });
  });

  router.post('/api/looms', (req, res) => {
    const body = req.body || {};
    const entryDate = String(body.entry_date || '').trim();
    const type = String(body.type || '').trim();
    const qty = parseFloat(body.quantity);
    const calcDetails = body.details !== undefined && body.details !== null ? String(body.details).trim() : '';

    if (calcDetails && !/^[0-9+\-*/.]+$/.test(calcDetails)) {
      return res.status(422).json({
        success: false,
        message: 'Calculation field only allows numbers and + - * / operators.',
      });
    }

    if (!entryDate || !['in', 'out'].includes(type) || Number.isNaN(qty) || qty < 0.001) {
      return res.status(422).json({ success: false, message: 'Invalid loom entry fields.' });
    }

    const ts = db.nowIso();
    const workerId = body.worker_id ? Number(body.worker_id) : null;
    const ins = db.run(
      `INSERT INTO looms (user_id, worker_id, entry_date, type, details, qty_in, qty_out, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.authUser.id,
        workerId,
        entryDate,
        type,
        calcDetails || null,
        type === 'in' ? qty : 0,
        type === 'out' ? qty : 0,
        body.notes || null,
        ts,
        ts,
      ]
    );

    const entry = db.get('SELECT * FROM looms WHERE id = ?', [ins.lastInsertRowid]);
    res.json({ success: true, message: 'Loom register entry added successfully!', entry });
  });

  router.put('/api/looms/:id', (req, res) => {
    const existing = db.get('SELECT * FROM looms WHERE user_id = ? AND id = ?', [req.authUser.id, req.params.id]);
    if (!existing) return res.status(404).json({ success: false, message: 'Loom entry not found' });

    const body = req.body || {};
    const entryDate = String(body.entry_date || '').trim();
    const type = String(body.type || '').trim();
    const qty = parseFloat(body.quantity);
    const calcDetails = body.details !== undefined && body.details !== null ? String(body.details).trim() : '';

    if (calcDetails && !/^[0-9+\-*/.]+$/.test(calcDetails)) {
      return res.status(422).json({
        success: false,
        message: 'Calculation field only allows numbers and + - * / operators.',
      });
    }

    if (!entryDate || !['in', 'out'].includes(type) || Number.isNaN(qty) || qty < 0.001) {
      return res.status(422).json({ success: false, message: 'Invalid loom entry fields.' });
    }

    const workerId = body.worker_id ? Number(body.worker_id) : null;
    db.run(
      `UPDATE looms SET worker_id = ?, entry_date = ?, type = ?, details = ?, qty_in = ?, qty_out = ?, notes = ?, updated_at = ? WHERE id = ?`,
      [
        workerId,
        entryDate,
        type,
        calcDetails || null,
        type === 'in' ? qty : 0,
        type === 'out' ? qty : 0,
        body.notes || null,
        db.nowIso(),
        existing.id,
      ]
    );

    const entry = db.get('SELECT * FROM looms WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Loom entry updated successfully.', entry });
  });

  router.delete('/api/looms/:id', (req, res) => {
    const existing = db.get('SELECT * FROM looms WHERE user_id = ? AND id = ?', [req.authUser.id, req.params.id]);
    if (!existing) return res.status(404).json({ success: false, message: 'Loom entry not found' });
    db.run('DELETE FROM looms WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Loom entry deleted successfully.' });
  });

  // ==================== WORKERS ====================
  function getWorkersList(req, res) {
    const userId = req.authUser.id;
    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(name LIKE ? OR phone LIKE ? OR address LIKE ?)');
      params.push(s, s, s);
    }

    const workers = db.all(`SELECT * FROM workers WHERE ${where.join(' AND ')} ORDER BY name ASC`, params);
    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      const rowsCsv = workers.map((w) => [w.name, w.phone || '-', w.address || '-']);
      return sendCsvDownload(res, 'Workers', ['Worker Name', 'Phone', 'Address'], rowsCsv);
    }
    if (wantsJson(req) || req.path === '/api/workers') {
      return res.json({ success: true, workers });
    }
    res.render('workers/index', {
      currentNav: 'workers',
      workers,
      query: req.query,
    });
  }

  router.get('/workers', getWorkersList);
  router.get('/api/workers', getWorkersList);

  router.post('/api/workers', (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(422).json({ success: false, message: 'Worker name is required.' });

    const ts = db.nowIso();
    const ins = db.run(
      `INSERT INTO workers (user_id, name, phone, address, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [req.authUser.id, name, body.phone || null, body.address || null, ts, ts]
    );
    const worker = db.get('SELECT * FROM workers WHERE id = ?', [ins.lastInsertRowid]);
    res.json({ success: true, worker, message: 'Worker added successfully!' });
  });

  router.put('/api/workers/:id', (req, res) => {
    const existing = db.get('SELECT * FROM workers WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Worker not found' });

    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(422).json({ success: false, message: 'Worker name is required.' });

    db.run(`UPDATE workers SET name = ?, phone = ?, address = ?, updated_at = ? WHERE id = ?`, [
      name,
      body.phone || null,
      body.address || null,
      db.nowIso(),
      existing.id,
    ]);
    const worker = db.get('SELECT * FROM workers WHERE id = ?', [existing.id]);
    res.json({ success: true, worker, message: 'Worker updated successfully!' });
  });

  router.delete('/api/workers/:id', (req, res) => {
    const existing = db.get('SELECT * FROM workers WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Worker not found' });

    const blockers = findBlockingRelations(db, [
      {
        label: 'Stock Register',
        sql: 'SELECT COUNT(*) AS cnt FROM stock_registers WHERE user_id = ? AND worker_id = ?',
        params: [req.authUser.id, existing.id],
      },
      {
        label: 'Looms',
        sql: 'SELECT COUNT(*) AS cnt FROM looms WHERE user_id = ? AND worker_id = ?',
        params: [req.authUser.id, existing.id],
      },
      {
        label: 'Borrow',
        sql: 'SELECT COUNT(*) AS cnt FROM borrows WHERE user_id = ? AND worker_id = ?',
        params: [req.authUser.id, existing.id],
      },
    ]);
    if (blockers.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete worker "${existing.name}" because related records exist: ${blockers.join(', ')}. Please delete the related records first before deleting this worker.`,
      });
    }

    db.run('DELETE FROM workers WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Worker deleted successfully!' });
  });

  // ==================== BORROWS ====================
  router.get('/borrows', (req, res) => {
    const userId = req.authUser.id;
    const workers = db.all('SELECT * FROM workers WHERE user_id = ? ORDER BY name ASC', [userId]);
    const workerMap = new Map(workers.map((w) => [w.id, w]));

    const allUserBorrows = db.all('SELECT * FROM borrows WHERE user_id = ?', [userId]);
    let totalGiven = 0;
    let totalReturned = 0;
    const workerBalances = {};

    for (const b of allUserBorrows) {
      const amt = Number(b.amount) || 0;
      if (b.type === 'given') {
        totalGiven += amt;
        workerBalances[b.worker_id] = (workerBalances[b.worker_id] || 0) + amt;
      } else {
        totalReturned += amt;
        workerBalances[b.worker_id] = (workerBalances[b.worker_id] || 0) - amt;
      }
    }
    const netBalance = totalGiven - totalReturned;
    const activeBorrowersCount = Object.values(workerBalances).filter((bal) => bal > 0).length;

    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.worker_id && String(req.query.worker_id).trim() !== '') {
      where.push('worker_id = ?');
      params.push(Number(req.query.worker_id));
    }
    if (req.query.type && ['given', 'returned'].includes(req.query.type)) {
      where.push('type = ?');
      params.push(req.query.type);
    }
    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(entry_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(entry_date) <= date(?)');
      params.push(req.query.to_date);
    }

    let filtered = db.all(
      `SELECT * FROM borrows WHERE ${where.join(' AND ')} ORDER BY entry_date DESC, id DESC`,
      params
    );

    filtered = filtered.map((b) => ({
      ...b,
      worker: b.worker_id ? workerMap.get(b.worker_id) || null : null,
    }));

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = String(req.query.search).trim().toLowerCase();
      filtered = filtered.filter(
        (b) =>
          String(b.notes || '').toLowerCase().includes(s) ||
          String(b.worker ? b.worker.name : '').toLowerCase().includes(s) ||
          String(b.worker ? b.worker.phone : '').toLowerCase().includes(s)
      );
    }

    if (req.query.export) {
      const exportType = String(req.query.export).toLowerCase();
      if (exportType === 'csv' || exportType === 'excel') {
        const filename = `Worker_Borrow_${formatTimestampDMYHM()}.csv`;
        const csv = buildCsvContent(
          [
            'Date',
            'Worker Name',
            'Given to Worker (Rs)',
            'Returned from Worker (Rs)',
            'Worker Borrow Balance (Rs)',
            'Remarks / Notes',
          ],
          filtered.map((b) => [
            formatDateDMY(b.entry_date),
            b.worker ? b.worker.name : 'Unknown',
            b.type === 'given' ? numberFormat(b.amount, 2) : '-',
            b.type === 'returned' ? numberFormat(b.amount, 2) : '-',
            numberFormat(Math.abs(workerBalances[b.worker_id] || 0), 2),
            b.notes ?? '-',
          ]),
          [
            'ALL-TIME OVERALL TOTALS',
            '',
            `Rs ${numberFormat(totalGiven, 2)}`,
            `Rs ${numberFormat(totalReturned, 2)}`,
            `Rs ${numberFormat(netBalance, 2)}`,
            '',
          ]
        );
        res.setHeader('Content-Type', 'text/csv; charset=UTF-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(csv);
      }

      const exportEntries = filtered.map((b) => ({
        id: b.id,
        date: formatDateDMY(b.entry_date),
        worker_name: b.worker ? b.worker.name : 'Unknown',
        worker_phone: b.worker && b.worker.phone ? b.worker.phone : '-',
        qty_in: b.type === 'given' ? numberFormat(b.amount, 2) : '-',
        qty_out: b.type === 'returned' ? numberFormat(b.amount, 2) : '-',
        calc_balance: numberFormat(Math.abs(workerBalances[b.worker_id] || 0), 2),
        notes: b.notes ?? '-',
      }));

      return res.json({
        success: true,
        entries: exportEntries,
        totals: {
          total_given: numberFormat(totalGiven, 2),
          total_returned: numberFormat(totalReturned, 2),
          balance: numberFormat(netBalance, 2),
          active_borrowers: activeBorrowersCount,
        },
      });
    }

    const borrows = buildPaginator(filtered, req, 25);
    res.render('borrows/index', {
      currentNav: 'borrows',
      borrows,
      workers,
      totalGiven,
      totalReturned,
      netBalance,
      activeBorrowersCount,
      workerBalances,
      query: req.query,
      today: todayYMD(),
    });
  });

  router.post('/api/borrows', (req, res) => {
    const body = req.body || {};
    const workerId = Number(body.worker_id);
    const entryDate = String(body.entry_date || '').trim();
    const type = String(body.type || '').trim();
    const amount = parseFloat(body.amount);

    if (!workerId || !entryDate || !['given', 'returned'].includes(type) || Number.isNaN(amount) || amount < 0.01) {
      return res.status(422).json({ success: false, message: 'Invalid borrow entry fields.' });
    }

    const worker = db.get('SELECT id FROM workers WHERE id = ?', [workerId]);
    if (!worker) return res.status(422).json({ success: false, message: 'Worker not found.' });

    const ts = db.nowIso();
    const ins = db.run(
      `INSERT INTO borrows (user_id, worker_id, entry_date, type, amount, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.authUser.id, workerId, entryDate, type, amount, body.notes || null, ts, ts]
    );
    const borrow = db.get('SELECT * FROM borrows WHERE id = ?', [ins.lastInsertRowid]);
    res.json({ success: true, borrow, message: 'Borrow entry added successfully!' });
  });

  router.put('/api/borrows/:id', (req, res) => {
    const existing = db.get('SELECT * FROM borrows WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Borrow entry not found' });

    const body = req.body || {};
    const workerId = Number(body.worker_id);
    const entryDate = String(body.entry_date || '').trim();
    const type = String(body.type || '').trim();
    const amount = parseFloat(body.amount);

    if (!workerId || !entryDate || !['given', 'returned'].includes(type) || Number.isNaN(amount) || amount < 0.01) {
      return res.status(422).json({ success: false, message: 'Invalid borrow entry fields.' });
    }

    db.run(
      `UPDATE borrows SET worker_id = ?, entry_date = ?, type = ?, amount = ?, notes = ?, updated_at = ? WHERE id = ?`,
      [workerId, entryDate, type, amount, body.notes || null, db.nowIso(), existing.id]
    );
    const borrow = db.get('SELECT * FROM borrows WHERE id = ?', [existing.id]);
    res.json({ success: true, borrow, message: 'Borrow entry updated successfully!' });
  });

  router.delete('/api/borrows/:id', (req, res) => {
    const existing = db.get('SELECT * FROM borrows WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Borrow entry not found' });
    db.run('DELETE FROM borrows WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Borrow entry deleted successfully!' });
  });

  // ==================== SETTINGS ====================
  router.get('/settings', (req, res) => {
    const setting = ensureUserSetting(db, req.authUser);

    if (wantsJson(req)) {
      return res.json({ success: true, setting });
    }

    res.render('settings/index', {
      currentNav: 'settings',
      setting,
    });
  });

  router.post('/api/settings', (req, res) => {
    const setting = ensureUserSetting(db, req.authUser);
    const body = req.body || {};

    const ts = db.nowIso();
    const newProfileName = body.profile_name !== undefined ? String(body.profile_name).trim() : setting.profile_name;

    db.run(
      `UPDATE settings SET
        profile_name = ?, profile_email = ?, profile_gstin = ?, profile_phone = ?,
        profile_state = ?, profile_state_code = ?, profile_address = ?,
        profile_bank_name = ?, profile_account_no = ?, profile_branch_name = ?, profile_ifsc = ?,
        profile_declaration = ?, profile_signatory = ?,
        default_tax_rate = ?, invoice_prefix = ?, invoice_start_value = ?,
        updated_at = ?
       WHERE id = ?`,
      [
        newProfileName,
        body.profile_email ?? setting.profile_email,
        body.profile_gstin ?? setting.profile_gstin,
        body.profile_phone ?? setting.profile_phone,
        body.profile_state ?? setting.profile_state,
        body.profile_state_code ?? setting.profile_state_code,
        body.profile_address ?? setting.profile_address,
        body.profile_bank_name ?? setting.profile_bank_name,
        body.profile_account_no ?? setting.profile_account_no,
        body.profile_branch_name ?? setting.profile_branch_name,
        body.profile_ifsc ?? setting.profile_ifsc,
        body.profile_declaration ?? setting.profile_declaration,
        body.profile_signatory ?? setting.profile_signatory,
        body.default_tax_rate !== undefined && body.default_tax_rate !== '' ? parseFloat(body.default_tax_rate) : setting.default_tax_rate,
        body.invoice_prefix ?? setting.invoice_prefix,
        body.invoice_start_value !== undefined && body.invoice_start_value !== '' ? parseInt(body.invoice_start_value, 10) : setting.invoice_start_value,
        ts,
        setting.id,
      ]
    );

    if (newProfileName) {
      db.run('UPDATE users SET business_name = ?, updated_at = ? WHERE id = ?', [
        newProfileName,
        ts,
        req.authUser.id,
      ]);
    }

    const updated = db.get('SELECT * FROM settings WHERE id = ?', [setting.id]);
    res.json({ success: true, message: 'Settings saved successfully.', setting: updated });
  });

  return router;
}

module.exports = createLedgerRouter;
