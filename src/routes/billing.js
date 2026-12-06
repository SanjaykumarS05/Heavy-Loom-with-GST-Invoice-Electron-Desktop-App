const express = require('express');
const db = require('../db');
const {
  formatDateDMY,
  todayYMD,
  numberFormat,
  round2,
  wantsJson,
  sendCsvDownload,
  ensureUserSetting,
  findBlockingRelations,
} = require('../helpers');

function createBillingRouter() {
  const router = express.Router();

  // ==================== DASHBOARD ====================
  function computeDashboardMetrics(userId, query) {
    const period = query.period || 'all';
    const now = new Date();
    const todayStr = todayYMD();
    const thisMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const thisMonthEndDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const thisMonthEnd = `${thisMonthEndDate.getFullYear()}-${String(thisMonthEndDate.getMonth() + 1).padStart(2, '0')}-${String(thisMonthEndDate.getDate()).padStart(2, '0')}`;

    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthStart = `${lastMonthDate.getFullYear()}-${String(lastMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
    const lastMonthEndDate = new Date(lastMonthDate.getFullYear(), lastMonthDate.getMonth() + 1, 0);
    const lastMonthEnd = `${lastMonthEndDate.getFullYear()}-${String(lastMonthEndDate.getMonth() + 1).padStart(2, '0')}-${String(lastMonthEndDate.getDate()).padStart(2, '0')}`;

    const where = ['user_id = ?'];
    const params = [userId];

    if (period === 'today') {
      where.push('date(invoice_date) = date(?)');
      params.push(todayStr);
    } else if (period === 'this_month') {
      where.push('date(invoice_date) BETWEEN date(?) AND date(?)');
      params.push(thisMonthStart, thisMonthEnd);
    } else if (period === 'last_month') {
      where.push('date(invoice_date) BETWEEN date(?) AND date(?)');
      params.push(lastMonthStart, lastMonthEnd);
    }

    if (query.search && String(query.search).trim() !== '') {
      const s = `%${String(query.search).trim()}%`;
      where.push('(invoice_number LIKE ? OR customer_name LIKE ? OR CAST(grand_total AS TEXT) LIKE ?)');
      params.push(s, s, s);
    }

    if (query.from_date && String(query.from_date).trim() !== '') {
      where.push('date(invoice_date) >= date(?)');
      params.push(query.from_date);
    }

    if (query.to_date && String(query.to_date).trim() !== '') {
      where.push('date(invoice_date) <= date(?)');
      params.push(query.to_date);
    }

    const whereSql = where.join(' AND ');
    const filteredInvoices = db.all(`SELECT * FROM invoices WHERE ${whereSql} ORDER BY created_at DESC, id DESC`, params);

    const totalInvoices = filteredInvoices.length;
    const totalCustomers = (db.get('SELECT COUNT(*) AS cnt FROM customers WHERE user_id = ?', [userId]) || {}).cnt || 0;
    const totalProducts = (db.get('SELECT COUNT(*) AS cnt FROM products WHERE user_id = ?', [userId]) || {}).cnt || 0;

    let overallValue = 0;
    let paidValue = 0;
    let outstandingValue = 0;
    let paidCount = 0;
    let partialCount = 0;
    let unpaidCount = 0;

    for (const inv of filteredInvoices) {
      const gt = Number(inv.grand_total) || 0;
      const pd = Number(inv.paid_amount) || 0;
      overallValue += gt;
      paidValue += pd;
      outstandingValue += Math.max(0, gt - pd);
      if (inv.status === 'paid') paidCount++;
      else if (inv.status === 'partial') partialCount++;
      else unpaidCount++;
    }

    const todayValRow = db.get(
      'SELECT COALESCE(SUM(grand_total), 0) AS total FROM invoices WHERE user_id = ? AND date(invoice_date) = date(?)',
      [userId, todayStr]
    );
    const thisMonthValRow = db.get(
      'SELECT COALESCE(SUM(grand_total), 0) AS total FROM invoices WHERE user_id = ? AND date(invoice_date) BETWEEN date(?) AND date(?)',
      [userId, thisMonthStart, thisMonthEnd]
    );
    const lastMonthValRow = db.get(
      'SELECT COALESCE(SUM(grand_total), 0) AS total FROM invoices WHERE user_id = ? AND date(invoice_date) BETWEEN date(?) AND date(?)',
      [userId, lastMonthStart, lastMonthEnd]
    );

    const recentInvoices = filteredInvoices.slice(0, 10);

    return {
      success: true,
      period,
      metrics: {
        totalInvoices,
        totalCustomers,
        totalProducts,
        overallValue: numberFormat(overallValue, 2, ''),
        paidValue: numberFormat(paidValue, 2, ''),
        outstandingValue: numberFormat(outstandingValue, 2, ''),
        todayValue: numberFormat(todayValRow ? todayValRow.total : 0, 2, ''),
        thisMonthValue: numberFormat(thisMonthValRow ? thisMonthValRow.total : 0, 2, ''),
        lastMonthValue: numberFormat(lastMonthValRow ? lastMonthValRow.total : 0, 2, ''),
        paidCount,
        partialCount,
        unpaidCount,
      },
      recentInvoices,
    };
  }

  router.get('/', (req, res) => {
    if (wantsJson(req)) {
      return res.json(computeDashboardMetrics(req.authUser.id, req.query));
    }
    res.render('dashboard/index', { currentNav: 'dashboard' });
  });

  router.get('/api/dashboard/metrics', (req, res) => {
    res.json(computeDashboardMetrics(req.authUser.id, req.query));
  });

  // ==================== BILLING ====================
  function computeNextInvoiceNumber(userId) {
    const setting = db.get('SELECT * FROM settings WHERE user_id = ?', [userId]);
    const prefix = (setting && setting.invoice_prefix) || 'GST';
    const startVal = (setting && Number(setting.invoice_start_value)) || 1;

    const lastInvoice = db.get(
      'SELECT * FROM invoices WHERE user_id = ? AND invoice_number LIKE ? ORDER BY id DESC LIMIT 1',
      [userId, `${prefix}%`]
    );

    let nextNum = startVal;
    if (lastInvoice && lastInvoice.invoice_number) {
      const numPart = String(lastInvoice.invoice_number).slice(prefix.length).replace(/[^0-9]/g, '');
      nextNum = Math.max((parseInt(numPart, 10) || 0) + 1, startVal);
    }

    return `${prefix}-${String(nextNum).padStart(4, '0')}`;
  }

  router.get('/billing', (req, res) => {
    res.render('billing/create', {
      currentNav: 'billing',
      today: todayYMD(),
    });
  });

  router.get('/api/billing/next-number', (req, res) => {
    res.json({
      success: true,
      invoice_number: computeNextInvoiceNumber(req.authUser.id),
    });
  });

  router.post('/api/invoices', (req, res) => {
    const userId = req.authUser.id;
    const body = req.body || {};
    const customerName = String(body.customer_name || '').trim();
    const invoiceDate = String(body.invoice_date || '').trim();
    const supplyType = String(body.supply_type || 'intra').trim();
    const items = Array.isArray(body.items) ? body.items : [];

    if (!customerName || !invoiceDate || items.length === 0) {
      return res.status(422).json({
        success: false,
        message: 'Customer name, bill date, and at least one item are required.',
      });
    }

    for (const item of items) {
      const qty = parseFloat(item.quantity);
      const rate = parseFloat(item.rate);
      if (!item.product_name || !String(item.product_name).trim() || Number.isNaN(qty) || qty < 0.01 || Number.isNaN(rate) || rate < 0) {
        return res.status(422).json({
          success: false,
          message: 'Each invoice item must have a product name, quantity >= 0.01, and rate >= 0.',
        });
      }
    }

    try {
      const result = db.transaction(() => {
        const ts = db.nowIso();

        // Check or create customer
        let customer = db.get('SELECT * FROM customers WHERE user_id = ? AND name = ?', [userId, customerName]);
        if (!customer) {
          const ins = db.run(
            `INSERT INTO customers (user_id, name, phone, email, gstin, address, state, state_code, balance, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.00, ?, ?)`,
            [
              userId,
              customerName,
              body.customer_phone || null,
              body.customer_email || null,
              body.customer_gstin || null,
              body.customer_address || null,
              body.customer_state || null,
              body.customer_state_code || null,
              ts,
              ts,
            ]
          );
          customer = db.get('SELECT * FROM customers WHERE id = ?', [ins.lastInsertRowid]);
        } else {
          db.run(
            `UPDATE customers SET phone = ?, email = ?, gstin = ?, address = ?, state = ?, state_code = ?, updated_at = ? WHERE id = ?`,
            [
              body.customer_phone || customer.phone,
              body.customer_email || customer.email,
              body.customer_gstin || customer.gstin,
              body.customer_address || customer.address,
              body.customer_state || customer.state,
              body.customer_state_code || customer.state_code,
              ts,
              customer.id,
            ]
          );
        }

        const invoiceNumber = computeNextInvoiceNumber(userId);
        let subtotal = 0;
        let taxableTotal = 0;
        let totalCgst = 0;
        let totalSgst = 0;
        let totalIgst = 0;

        const itemsData = [];
        for (const item of items) {
          const qty = parseFloat(item.quantity) || 0;
          const rate = parseFloat(item.rate) || 0;
          const taxRate = parseFloat(item.tax_rate) || 0;
          const lineTaxable = qty * rate;

          let cgst = 0;
          let sgst = 0;
          let igst = 0;

          if (supplyType === 'intra') {
            const halfRate = taxRate / 2;
            cgst = round2(lineTaxable * (halfRate / 100));
            sgst = round2(lineTaxable * (halfRate / 100));
          } else if (supplyType === 'inter') {
            igst = round2(lineTaxable * (taxRate / 100));
          }

          const lineTotal = lineTaxable + cgst + sgst + igst;
          subtotal += lineTaxable;
          taxableTotal += lineTaxable;
          totalCgst += cgst;
          totalSgst += sgst;
          totalIgst += igst;

          const rawProdId = item.product_id;
          const productId = rawProdId && /^\d+$/.test(String(rawProdId)) ? Number(rawProdId) : null;

          itemsData.push({
            product_id: productId,
            product_name: String(item.product_name).trim(),
            hsn_code: item.hsn_code || '',
            unit: item.unit || 'Kgs',
            quantity: qty,
            rate,
            tax_rate: taxRate,
            taxable_amount: lineTaxable,
            cgst_amount: cgst,
            sgst_amount: sgst,
            igst_amount: igst,
            total_amount: lineTotal,
          });

          if (productId) {
            const prod = db.get('SELECT * FROM products WHERE user_id = ? AND id = ?', [userId, productId]);
            if (prod) {
              db.run('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?', [qty, ts, prod.id]);
            }
          }
        }

        const discount = parseFloat(body.discount_amount) || 0;
        const rawGrandTotal = Math.max(0, subtotal + totalCgst + totalSgst + totalIgst - discount);
        const roundedGrandTotal = Math.round(rawGrandTotal);
        const roundOff = round2(roundedGrandTotal - rawGrandTotal);

        const paidAmount = parseFloat(body.paid_amount) || 0;
        let status = 'unpaid';
        if (paidAmount >= roundedGrandTotal && roundedGrandTotal > 0) {
          status = 'paid';
        } else if (paidAmount > 0) {
          status = 'partial';
        }

        const invRes = db.run(
          `INSERT INTO invoices (
            user_id, invoice_number, invoice_date, customer_id, customer_name,
            customer_phone, customer_address, customer_gstin, customer_state, customer_state_code,
            supply_type, e_way_bill_no, delivery_note, reference_no_date, other_references,
            buyers_order_no, buyers_order_date, dispatch_doc_no, delivery_note_date,
            dispatched_through, destination, terms_of_delivery, subtotal, taxable_amount,
            cgst_amount, sgst_amount, igst_amount, discount_amount, round_off, grand_total,
            paid_amount, status, payment_mode, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            invoiceNumber,
            invoiceDate,
            customer ? customer.id : null,
            customerName,
            body.customer_phone || null,
            body.customer_address || null,
            body.customer_gstin || null,
            body.customer_state || null,
            body.customer_state_code || null,
            supplyType,
            body.e_way_bill_no || null,
            body.delivery_note || null,
            body.reference_no_date || null,
            body.other_references || null,
            body.buyers_order_no || null,
            body.buyers_order_date || null,
            body.dispatch_doc_no || null,
            body.delivery_note_date || null,
            body.dispatched_through || null,
            body.destination || null,
            body.terms_of_delivery || null,
            subtotal,
            taxableTotal,
            totalCgst,
            totalSgst,
            totalIgst,
            discount,
            roundOff,
            roundedGrandTotal,
            paidAmount,
            status,
            body.payment_mode || null,
            body.notes || null,
            ts,
            ts,
          ]
        );
        const invoiceId = invRes.lastInsertRowid;

        for (const it of itemsData) {
          db.run(
            `INSERT INTO invoice_items (
              invoice_id, product_id, product_name, hsn_code, unit, quantity, rate,
              tax_rate, taxable_amount, cgst_amount, sgst_amount, igst_amount, total_amount,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              invoiceId,
              it.product_id,
              it.product_name,
              it.hsn_code,
              it.unit,
              it.quantity,
              it.rate,
              it.tax_rate,
              it.taxable_amount,
              it.cgst_amount,
              it.sgst_amount,
              it.igst_amount,
              it.total_amount,
              ts,
              ts,
            ]
          );
        }

        if (paidAmount > 0) {
          const payNum = 'PAY-' + Math.floor(10000 + Math.random() * 90000);
          db.run(
            `INSERT INTO payments (user_id, customer_id, invoice_id, payment_number, payment_date, amount, payment_mode, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              userId,
              customer ? customer.id : null,
              invoiceId,
              payNum,
              invoiceDate,
              paidAmount,
              body.payment_mode || 'cash',
              `Payment for invoice ${invoiceNumber}`,
              ts,
              ts,
            ]
          );
        }

        if (customer) {
          const dueAmount = Math.max(0, roundedGrandTotal - paidAmount);
          db.run('UPDATE customers SET balance = balance + ?, updated_at = ? WHERE id = ?', [
            dueAmount,
            ts,
            customer.id,
          ]);
        }

        const invoice = db.get('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
        invoice.items = db.all('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);
        return invoice;
      });

      return res.json({
        success: true,
        invoice: result,
        print_url: `/invoices/${result.id}/print`,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==================== INVOICES ====================
  router.get('/invoices', (req, res) => {
    const userId = req.authUser.id;
    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(invoice_number LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ?)');
      params.push(s, s, s);
    }
    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(invoice_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(invoice_date) <= date(?)');
      params.push(req.query.to_date);
    }
    if (req.query.status && req.query.status !== 'all') {
      where.push('status = ?');
      params.push(req.query.status);
    }

    const whereSql = where.join(' AND ');

    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      const allInvoices = db.all(`SELECT * FROM invoices WHERE ${whereSql} ORDER BY id DESC`, params);
      let sumGrand = 0;
      let sumPaid = 0;
      let sumRemaining = 0;
      const rowsCsv = allInvoices.map((inv) => {
        const gt = Number(inv.grand_total) || 0;
        const paid = Number(inv.paid_amount) || 0;
        const rem = round2(Math.max(0, gt - paid));
        sumGrand += gt;
        sumPaid += paid;
        sumRemaining += rem;
        return [
          inv.invoice_number,
          formatDateDMY(inv.invoice_date),
          inv.customer_name,
          inv.customer_phone || '-',
          inv.customer_gstin || '-',
          String(inv.supply_type || '').toUpperCase(),
          numberFormat(gt, 2, ''),
          numberFormat(paid, 2, ''),
          numberFormat(rem, 2, ''),
          String(inv.status || '').toUpperCase(),
        ];
      });
      return sendCsvDownload(
        res,
        'Invoices',
        ['Invoice No', 'Date', 'Customer Name', 'Phone', 'GSTIN', 'Supply Type', 'Grand Total (₹)', 'Paid (₹)', 'Remaining Balance (₹)', 'Status'],
        rowsCsv,
        ['TOTAL', '', '', '', '', '', numberFormat(sumGrand, 2, ''), numberFormat(sumPaid, 2, ''), numberFormat(sumRemaining, 2, ''), '']
      );
    }

    const total = (db.get(`SELECT COUNT(*) AS cnt FROM invoices WHERE ${whereSql}`, params) || {}).cnt || 0;
    const perPage = 15;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const offset = (page - 1) * perPage;

    const rows = db.all(
      `SELECT * FROM invoices WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );

    for (const inv of rows) {
      inv.remaining_balance = round2(Math.max(0, (Number(inv.grand_total) || 0) - (Number(inv.paid_amount) || 0)));
      inv.items = db.all('SELECT * FROM invoice_items WHERE invoice_id = ?', [inv.id]);
      inv.customer = inv.customer_id
        ? db.get('SELECT * FROM customers WHERE id = ?', [inv.customer_id])
        : null;
    }

    const paginator = {
      data: rows,
      current_page: page,
      last_page: lastPage,
      per_page: perPage,
      total,
      from: total === 0 ? 0 : offset + 1,
      to: Math.min(offset + perPage, total),
    };

    if (wantsJson(req)) {
      return res.json({ success: true, invoices: paginator });
    }

    res.render('invoices/index', {
      currentNav: 'invoices',
      invoices: paginator,
      query: req.query,
    });
  });

  router.get('/invoices/:id/print', (req, res) => {
    const userId = req.authUser.id;
    const invoice = db.get('SELECT * FROM invoices WHERE user_id = ? AND id = ?', [userId, req.params.id]);
    if (!invoice) return res.status(404).send('Invoice not found');

    invoice.items = db.all('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);
    invoice.customer = invoice.customer_id
      ? db.get('SELECT * FROM customers WHERE id = ?', [invoice.customer_id])
      : null;

    const setting = ensureUserSetting(db, req.authUser);
    res.render('invoices/print', { invoice, setting });
  });

  router.get('/invoices/:id', (req, res) => {
    const userId = req.authUser.id;
    const invoice = db.get('SELECT * FROM invoices WHERE user_id = ? AND id = ?', [userId, req.params.id]);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    invoice.items = db.all('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);
    invoice.customer = invoice.customer_id
      ? db.get('SELECT * FROM customers WHERE id = ?', [invoice.customer_id])
      : null;
    invoice.payments = db.all('SELECT * FROM payments WHERE invoice_id = ?', [invoice.id]);

    res.json({ success: true, invoice });
  });

  router.delete('/api/invoices/:id', (req, res) => {
    const userId = req.authUser.id;
    const invoice = db.get('SELECT * FROM invoices WHERE user_id = ? AND id = ?', [userId, req.params.id]);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const items = db.all('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);

    db.transaction(() => {
      const ts = db.nowIso();
      for (const item of items) {
        if (item.product_id) {
          db.run('UPDATE products SET stock = stock + ?, updated_at = ? WHERE user_id = ? AND id = ?', [
            item.quantity,
            ts,
            userId,
            item.product_id,
          ]);
        }
      }

      if (invoice.customer_id) {
        const dueAmount = Math.max(0, Number(invoice.grand_total) - Number(invoice.paid_amount));
        db.run('UPDATE customers SET balance = balance - ?, updated_at = ? WHERE user_id = ? AND id = ?', [
          dueAmount,
          ts,
          userId,
          invoice.customer_id,
        ]);
      }

      db.run('DELETE FROM payments WHERE invoice_id = ?', [invoice.id]);
      db.run('DELETE FROM invoices WHERE id = ?', [invoice.id]);
    });

    res.json({ success: true, message: 'Invoice deleted successfully.' });
  });

  // ==================== DELIVERY SHEETS ====================
  router.get('/delivery-sheets', (req, res) => {
    const userId = req.authUser.id;
    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(sheet_number LIKE ? OR driver_name LIKE ? OR vehicle_number LIKE ?)');
      params.push(s, s, s);
    }
    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(sheet_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(sheet_date) <= date(?)');
      params.push(req.query.to_date);
    }

    const sheets = db.all(`SELECT * FROM delivery_sheets WHERE ${where.join(' AND ')} ORDER BY id DESC`, params);
    for (const sh of sheets) {
      const shItems = db.all('SELECT * FROM delivery_sheet_items WHERE delivery_sheet_id = ?', [sh.id]);
      for (const it of shItems) {
        it.invoice = db.get('SELECT * FROM invoices WHERE id = ?', [it.invoice_id]);
      }
      sh.items = shItems;
    }

    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      const rowsCsv = sheets.map((sh) => [
        sh.sheet_number,
        formatDateDMY(sh.sheet_date),
        sh.driver_name || '-',
        sh.vehicle_number || '-',
        sh.items.length,
        sh.items.map((it) => (it.invoice ? it.invoice.invoice_number : '')).filter(Boolean).join(', ') || '-',
        sh.notes || '-',
      ]);
      return sendCsvDownload(
        res,
        'Delivery_Sheets',
        ['Sheet No', 'Date', 'Driver Name', 'Vehicle No', 'Invoices Count', 'Invoice Numbers', 'Notes'],
        rowsCsv
      );
    }

    if (wantsJson(req)) {
      return res.json({ success: true, sheets });
    }

    res.render('delivery_sheets/index', {
      currentNav: 'delivery-sheets',
      sheets,
      query: req.query,
      today: todayYMD(),
    });
  });

  router.get('/api/delivery-sheets/next-number', (req, res) => {
    const cnt = (db.get('SELECT COUNT(*) AS cnt FROM delivery_sheets WHERE user_id = ?', [req.authUser.id]) || {}).cnt || 0;
    res.json({
      success: true,
      sheet_number: `DS-${String(cnt + 1).padStart(4, '0')}`,
    });
  });

  router.post('/api/delivery-sheets', (req, res) => {
    const userId = req.authUser.id;
    const body = req.body || {};
    const sheetDate = String(body.sheet_date || '').trim();
    const invoiceIds = Array.isArray(body.invoice_ids) ? body.invoice_ids : [];

    if (!sheetDate || invoiceIds.length === 0) {
      return res.status(422).json({
        success: false,
        message: 'Sheet date and at least one invoice are required.',
      });
    }

    const sheet = db.transaction(() => {
      const ts = db.nowIso();
      const cnt = (db.get('SELECT COUNT(*) AS cnt FROM delivery_sheets WHERE user_id = ?', [userId]) || {}).cnt || 0;
      const sheetNumber = `DS-${String(cnt + 1).padStart(4, '0')}`;

      const ins = db.run(
        `INSERT INTO delivery_sheets (user_id, sheet_number, sheet_date, driver_name, vehicle_number, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          sheetNumber,
          sheetDate,
          body.driver_name || null,
          body.vehicle_number || null,
          body.notes || null,
          ts,
          ts,
        ]
      );
      const sheetId = ins.lastInsertRowid;

      for (const invId of invoiceIds) {
        db.run(
          `INSERT INTO delivery_sheet_items (delivery_sheet_id, invoice_id, status, created_at, updated_at)
           VALUES (?, ?, 'pending', ?, ?)`,
          [sheetId, Number(invId), ts, ts]
        );
      }

      const sh = db.get('SELECT * FROM delivery_sheets WHERE id = ?', [sheetId]);
      sh.items = db.all('SELECT * FROM delivery_sheet_items WHERE delivery_sheet_id = ?', [sheetId]);
      for (const it of sh.items) {
        it.invoice = db.get('SELECT * FROM invoices WHERE id = ?', [it.invoice_id]);
      }
      return sh;
    });

    res.json({
      success: true,
      sheet,
      print_url: `/delivery-sheets/${sheet.id}/print`,
    });
  });

  router.get('/delivery-sheets/:id/print', (req, res) => {
    const userId = req.authUser.id;
    const sheet = db.get('SELECT * FROM delivery_sheets WHERE user_id = ? AND id = ?', [userId, req.params.id]);
    if (!sheet) return res.status(404).send('Delivery sheet not found');

    sheet.items = db.all('SELECT * FROM delivery_sheet_items WHERE delivery_sheet_id = ?', [sheet.id]);
    for (const it of sheet.items) {
      it.invoice = db.get('SELECT * FROM invoices WHERE id = ?', [it.invoice_id]);
      if (it.invoice) {
        it.invoice.items = db.all('SELECT * FROM invoice_items WHERE invoice_id = ?', [it.invoice.id]);
      }
    }

    res.render('delivery_sheets/print', { sheet });
  });

  router.delete('/api/delivery-sheets/:id', (req, res) => {
    const sheet = db.get('SELECT * FROM delivery_sheets WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!sheet) return res.status(404).json({ success: false, message: 'Delivery sheet not found' });

    db.run('DELETE FROM delivery_sheets WHERE id = ?', [sheet.id]);
    res.json({ success: true, message: 'Delivery sheet deleted successfully.' });
  });

  // ==================== PAYMENTS ====================
  router.get('/payments', (req, res) => {
    const userId = req.authUser.id;
    const where = ['p.user_id = ?'];
    const params = [userId];

    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(p.payment_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(p.payment_date) <= date(?)');
      params.push(req.query.to_date);
    }
    if (req.query.payment_mode && req.query.payment_mode !== 'all') {
      where.push('p.payment_mode = ?');
      params.push(req.query.payment_mode);
    }

    let payments = db.all(
      `SELECT p.*, c.name AS customer_name_rel, i.invoice_number AS invoice_number_rel
       FROM payments p
       LEFT JOIN customers c ON p.customer_id = c.id
       LEFT JOIN invoices i ON p.invoice_id = i.id
       WHERE ${where.join(' AND ')}
       ORDER BY p.id DESC`,
      params
    );

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = String(req.query.search).trim().toLowerCase();
      payments = payments.filter(
        (p) =>
          String(p.payment_number || '').toLowerCase().includes(s) ||
          String(p.reference_number || '').toLowerCase().includes(s) ||
          String(p.customer_name_rel || '').toLowerCase().includes(s) ||
          String(p.invoice_number_rel || '').toLowerCase().includes(s)
      );
    }

    payments = payments.map((p) => ({
      ...p,
      customer: p.customer_id ? { id: p.customer_id, name: p.customer_name_rel } : null,
      invoice: p.invoice_id ? { id: p.invoice_id, invoice_number: p.invoice_number_rel } : null,
    }));

    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      let totalAmt = 0;
      const rowsCsv = payments.map((p) => {
        const amt = Number(p.amount) || 0;
        totalAmt += amt;
        return [
          p.payment_number || '-',
          formatDateDMY(p.payment_date),
          p.customer ? p.customer.name : '-',
          p.invoice ? p.invoice.invoice_number : '-',
          String(p.payment_mode || '').toUpperCase(),
          p.reference_number || '-',
          numberFormat(amt, 2, ''),
        ];
      });
      return sendCsvDownload(
        res,
        'Payments',
        ['Payment No', 'Date', 'Customer', 'Invoice No', 'Payment Mode', 'Reference / UTR', 'Amount (₹)'],
        rowsCsv,
        ['TOTAL', '', '', '', '', '', numberFormat(totalAmt, 2, '')]
      );
    }

    if (wantsJson(req)) {
      return res.json({ success: true, payments });
    }

    res.render('payments/index', {
      currentNav: 'payments',
      payments,
      query: req.query,
      today: todayYMD(),
    });
  });

  router.post('/api/payments', (req, res) => {
    const userId = req.authUser.id;
    const body = req.body || {};
    const paymentDate = String(body.payment_date || '').trim();
    const amount = parseFloat(body.amount);
    const paymentMode = String(body.payment_mode || 'cash').trim();

    if (!paymentDate || Number.isNaN(amount) || amount < 0.01) {
      return res.status(422).json({
        success: false,
        message: 'Payment date and valid amount (>= 0.01) are required.',
      });
    }

    const customerId = body.customer_id ? Number(body.customer_id) : null;
    const invoiceId = body.invoice_id ? Number(body.invoice_id) : null;

    const payment = db.transaction(() => {
      const ts = db.nowIso();
      const paymentNum = 'PAY-' + Math.floor(10000 + Math.random() * 90000);
      const ins = db.run(
        `INSERT INTO payments (user_id, customer_id, invoice_id, payment_number, payment_date, amount, payment_mode, reference_number, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          customerId,
          invoiceId,
          paymentNum,
          paymentDate,
          amount,
          paymentMode,
          body.reference_number || null,
          body.notes || null,
          ts,
          ts,
        ]
      );

      if (invoiceId) {
        const inv = db.get('SELECT * FROM invoices WHERE user_id = ? AND id = ?', [userId, invoiceId]);
        if (inv) {
          const newPaid = Number(inv.paid_amount) + amount;
          const status = newPaid >= Number(inv.grand_total) ? 'paid' : 'partial';
          db.run('UPDATE invoices SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
            newPaid,
            status,
            ts,
            inv.id,
          ]);
        }
      }

      if (customerId) {
        db.run('UPDATE customers SET balance = balance - ?, updated_at = ? WHERE user_id = ? AND id = ?', [
          amount,
          ts,
          userId,
          customerId,
        ]);
      }

      const row = db.get('SELECT * FROM payments WHERE id = ?', [ins.lastInsertRowid]);
      row.customer = customerId ? db.get('SELECT * FROM customers WHERE id = ?', [customerId]) : null;
      row.invoice = invoiceId ? db.get('SELECT * FROM invoices WHERE id = ?', [invoiceId]) : null;
      return row;
    });

    res.json({ success: true, payment });
  });

  router.delete('/api/payments/:id', (req, res) => {
    const userId = req.authUser.id;
    const payment = db.get('SELECT * FROM payments WHERE user_id = ? AND id = ?', [userId, req.params.id]);
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });

    db.transaction(() => {
      const ts = db.nowIso();
      if (payment.invoice_id) {
        const inv = db.get('SELECT * FROM invoices WHERE user_id = ? AND id = ?', [userId, payment.invoice_id]);
        if (inv) {
          const newPaid = Math.max(0, Number(inv.paid_amount) - Number(payment.amount));
          const gt = Number(inv.grand_total);
          const status = newPaid >= gt && gt > 0 ? 'paid' : newPaid > 0 ? 'partial' : 'unpaid';
          db.run('UPDATE invoices SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
            newPaid,
            status,
            ts,
            inv.id,
          ]);
        }
      }

      if (payment.customer_id) {
        db.run('UPDATE customers SET balance = balance + ?, updated_at = ? WHERE user_id = ? AND id = ?', [
          payment.amount,
          ts,
          userId,
          payment.customer_id,
        ]);
      }

      db.run('DELETE FROM payments WHERE id = ?', [payment.id]);
    });

    res.json({ success: true, message: 'Payment deleted successfully.' });
  });

  // ==================== CUSTOMERS ====================
  function getCustomersList(req, res) {
    const userId = req.authUser.id;
    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(name LIKE ? OR phone LIKE ? OR email LIKE ? OR gstin LIKE ?)');
      params.push(s, s, s, s);
    }

    const customers = db.all(`SELECT * FROM customers WHERE ${where.join(' AND ')} ORDER BY name ASC`, params);
    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      let totalBal = 0;
      const rowsCsv = customers.map((c) => {
        const bal = Number(c.balance) || 0;
        totalBal += bal;
        return [
          c.name,
          c.phone || '-',
          c.email || '-',
          c.gstin || '-',
          c.address || '-',
          c.state ? `${c.state_code || ''} - ${c.state}`.replace(/^\s*-\s*/, '') : '-',
          numberFormat(bal, 2, ''),
        ];
      });
      return sendCsvDownload(
        res,
        'Customers',
        ['Customer Name', 'Phone', 'Email', 'GSTIN', 'Address', 'State', 'Outstanding Balance (₹)'],
        rowsCsv,
        ['TOTAL OUTSTANDING', '', '', '', '', '', numberFormat(totalBal, 2, '')]
      );
    }
    if (wantsJson(req) || req.path === '/api/customers') {
      return res.json({ success: true, customers });
    }
    res.render('customers/index', {
      currentNav: 'customers',
      customers,
      query: req.query,
    });
  }

  router.get('/customers', getCustomersList);
  router.get('/api/customers', getCustomersList);

  router.post('/api/customers', (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(422).json({ success: false, message: 'Customer name is required.' });

    const ts = db.nowIso();
    const ins = db.run(
      `INSERT INTO customers (user_id, name, phone, email, gstin, address, state, state_code, balance, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.authUser.id,
        name,
        body.phone || null,
        body.email || null,
        body.gstin || null,
        body.address || null,
        body.state || null,
        body.state_code || null,
        parseFloat(body.balance) || 0,
        ts,
        ts,
      ]
    );
    const customer = db.get('SELECT * FROM customers WHERE id = ?', [ins.lastInsertRowid]);
    res.json({ success: true, customer });
  });

  router.put('/api/customers/:id', (req, res) => {
    const existing = db.get('SELECT * FROM customers WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Customer not found' });

    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(422).json({ success: false, message: 'Customer name is required.' });

    db.run(
      `UPDATE customers SET name = ?, phone = ?, email = ?, gstin = ?, address = ?, state = ?, state_code = ?, balance = ?, updated_at = ? WHERE id = ?`,
      [
        name,
        body.phone || null,
        body.email || null,
        body.gstin || null,
        body.address || null,
        body.state || null,
        body.state_code || null,
        body.balance !== undefined ? parseFloat(body.balance) || 0 : existing.balance,
        db.nowIso(),
        existing.id,
      ]
    );
    const customer = db.get('SELECT * FROM customers WHERE id = ?', [existing.id]);
    res.json({ success: true, customer });
  });

  router.delete('/api/customers/:id', (req, res) => {
    const existing = db.get('SELECT * FROM customers WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Customer not found' });

    const blockers = findBlockingRelations(db, [
      {
        label: 'Invoices',
        sql: 'SELECT COUNT(*) AS cnt FROM invoices WHERE user_id = ? AND customer_id = ?',
        params: [req.authUser.id, existing.id],
      },
      {
        label: 'Payments',
        sql: 'SELECT COUNT(*) AS cnt FROM payments WHERE user_id = ? AND customer_id = ?',
        params: [req.authUser.id, existing.id],
      },
    ]);
    if (blockers.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete customer "${existing.name}" because related records exist: ${blockers.join(', ')}. Please delete the related records first before deleting this customer.`,
      });
    }

    db.run('DELETE FROM customers WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Customer deleted successfully.' });
  });

  // ==================== PRODUCTS ====================
  function getProductsList(req, res) {
    const userId = req.authUser.id;
    const where = ['user_id = ?'];
    const params = [userId];

    if (req.query.search && String(req.query.search).trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(name LIKE ? OR hsn_code LIKE ?)');
      params.push(s, s);
    }

    const products = db.all(`SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY name ASC`, params);
    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      const rowsCsv = products.map((p) => [
        p.name,
        p.hsn_code || '-',
        p.unit,
        numberFormat(p.price, 2, ''),
        p.tax_rate,
        p.stock,
      ]);
      return sendCsvDownload(
        res,
        'Products',
        ['Product Name', 'HSN / SAC', 'Unit', 'Price (₹)', 'GST Rate (%)', 'Stock'],
        rowsCsv
      );
    }
    if (wantsJson(req) || req.path === '/api/products') {
      return res.json({ success: true, products });
    }
    res.render('products/index', {
      currentNav: 'products',
      products,
      query: req.query,
    });
  }

  router.get('/products', getProductsList);
  router.get('/api/products', getProductsList);

  router.post('/api/products', (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const unit = String(body.unit || 'Kgs').trim();
    const price = parseFloat(body.price);
    const taxRate = parseFloat(body.tax_rate);
    const stock = parseFloat(body.stock);

    if (!name || Number.isNaN(price) || price < 0 || Number.isNaN(taxRate) || taxRate < 0 || Number.isNaN(stock)) {
      return res.status(422).json({ success: false, message: 'Invalid product fields.' });
    }

    const ts = db.nowIso();
    const ins = db.run(
      `INSERT INTO products (user_id, name, hsn_code, unit, price, tax_rate, stock, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.authUser.id, name, body.hsn_code || null, unit, price, taxRate, stock, ts, ts]
    );
    const product = db.get('SELECT * FROM products WHERE id = ?', [ins.lastInsertRowid]);
    res.json({ success: true, product });
  });

  router.put('/api/products/:id', (req, res) => {
    const existing = db.get('SELECT * FROM products WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Product not found' });

    const body = req.body || {};
    const name = String(body.name || '').trim();
    const unit = String(body.unit || 'Kgs').trim();
    const price = parseFloat(body.price);
    const taxRate = parseFloat(body.tax_rate);
    const stock = parseFloat(body.stock);

    if (!name || Number.isNaN(price) || price < 0 || Number.isNaN(taxRate) || taxRate < 0 || Number.isNaN(stock)) {
      return res.status(422).json({ success: false, message: 'Invalid product fields.' });
    }

    db.run(
      `UPDATE products SET name = ?, hsn_code = ?, unit = ?, price = ?, tax_rate = ?, stock = ?, updated_at = ? WHERE id = ?`,
      [name, body.hsn_code || null, unit, price, taxRate, stock, db.nowIso(), existing.id]
    );
    const product = db.get('SELECT * FROM products WHERE id = ?', [existing.id]);
    res.json({ success: true, product });
  });

  router.delete('/api/products/:id', (req, res) => {
    const existing = db.get('SELECT * FROM products WHERE user_id = ? AND id = ?', [
      req.authUser.id,
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ success: false, message: 'Product not found' });

    const blockers = findBlockingRelations(db, [
      {
        label: 'Invoices',
        sql: 'SELECT COUNT(DISTINCT ii.invoice_id) AS cnt FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE i.user_id = ? AND ii.product_id = ?',
        params: [req.authUser.id, existing.id],
      },
    ]);
    if (blockers.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete product "${existing.name}" because it is used in existing ${blockers.join(', ')}. Please delete the related invoice(s) first before deleting this product.`,
      });
    }

    db.run('DELETE FROM products WHERE id = ?', [existing.id]);
    res.json({ success: true, message: 'Product deleted successfully.' });
  });

  // ==================== PRODUCT SALES ====================
  router.get('/product-sales', (req, res) => {
    const userId = req.authUser.id;
    const where = ['i.user_id = ?'];
    const params = [userId];

    if (req.query.from_date && String(req.query.from_date).trim() !== '') {
      where.push('date(i.invoice_date) >= date(?)');
      params.push(req.query.from_date);
    }
    if (req.query.to_date && String(req.query.to_date).trim() !== '') {
      where.push('date(i.invoice_date) <= date(?)');
      params.push(req.query.to_date);
    }
    if (req.query.search && String(req.query.search).trim() !== '') {
      where.push('ii.product_name LIKE ?');
      params.push(`%${String(req.query.search).trim()}%`);
    }

    const sales = db.all(
      `SELECT ii.product_name, ii.unit, ii.tax_rate,
              SUM(ii.quantity) AS total_qty,
              SUM(ii.taxable_amount) AS total_taxable,
              SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount) AS total_tax,
              SUM(ii.total_amount) AS total_sales
       FROM invoice_items ii
       INNER JOIN invoices i ON ii.invoice_id = i.id
       WHERE ${where.join(' AND ')}
       GROUP BY ii.product_name, ii.unit, ii.tax_rate
       ORDER BY total_sales DESC`,
      params
    );

    if (req.query.export && ['csv', 'excel'].includes(String(req.query.export).toLowerCase())) {
      let sumQty = 0;
      let sumTaxable = 0;
      let sumTax = 0;
      let sumSales = 0;
      const rowsCsv = sales.map((s) => {
        const qty = Number(s.total_qty) || 0;
        const taxable = Number(s.total_taxable) || 0;
        const tax = Number(s.total_tax) || 0;
        const total = Number(s.total_sales) || 0;
        sumQty += qty;
        sumTaxable += taxable;
        sumTax += tax;
        sumSales += total;
        return [
          s.product_name,
          s.unit,
          `${s.tax_rate}%`,
          numberFormat(qty, 2, ''),
          numberFormat(taxable, 2, ''),
          numberFormat(tax, 2, ''),
          numberFormat(total, 2, ''),
        ];
      });
      return sendCsvDownload(
        res,
        'Product_Sales',
        ['Product Name', 'Unit', 'GST %', 'Total Qty Sold', 'Taxable Amount (₹)', 'Total GST Tax (₹)', 'Total Sales Value (₹)'],
        rowsCsv,
        ['TOTAL', '', '', numberFormat(sumQty, 2, ''), numberFormat(sumTaxable, 2, ''), numberFormat(sumTax, 2, ''), numberFormat(sumSales, 2, '')]
      );
    }

    if (wantsJson(req)) {
      return res.json({ success: true, sales });
    }

    res.render('product_sales/index', {
      currentNav: 'product-sales',
      sales,
      query: req.query,
    });
  });

  return router;
}

module.exports = createBillingRouter;
