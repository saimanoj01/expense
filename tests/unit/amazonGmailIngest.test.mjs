import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const repoRoot = process.cwd();
const parseGmailPy = path.join(
  repoRoot,
  '.agents/skills/expense-ingest/scripts/parse_amazon_gmail.py'
);
const walletReconcilePy = path.join(
  repoRoot,
  '.agents/skills/expense-ingest/scripts/wallet_reconcile.py'
);
const ingestCliPy = path.join(
  repoRoot,
  '.agents/skills/expense-ingest/scripts/ingest_transactions.py'
);
const ingestRunnerMjs = path.join(
  repoRoot,
  '.agents/skills/expense-ingest/scripts/ingest_runner.mjs'
);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebula-amzn-gmail-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function b64url(text) {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function makeNotesJson(extraRows = []) {
  return JSON.stringify({
    values: [
      ['key', 'note'],
      [
        '__meta_ingest_state__',
        JSON.stringify({
          text: JSON.stringify({ version: 1, tombstones: [], sources: {}, recentRuns: [] }),
          updatedAt: '2026-12-06T00:00:00Z',
        }),
      ],
      ...extraRows,
    ],
  });
}

test('1. parse_amazon_gmail.py extracts Synchrony alerts, Amazon shipment/order/refund emails, enforces strict enrichOnly default & payment-method guard', () => {
  withTempDir(dir => {
    const syfPath = path.join(dir, 'synchrony.txt');
    const amznPath = path.join(dir, 'amazon.txt');
    const walletPath = path.join(dir, 'wallet.json');
    const outPath = path.join(dir, 'unified.json');

    fs.writeFileSync(
      syfPath,
      [
        'Message ID: 18f001aaa',
        'From: Synchrony Bank <alerts@synchrony.com>',
        'Date: Mon, 07 Dec 2026 09:15:00 -0800',
        'Subject: Card-Not-Present Transaction Alert',
        '',
        'A purchase of $47.83 was made on your Amazon Prime Store Card ending in 9123.',
        'Merchant: AMZN Mktp US',
        'Transaction Date: 12/07/2026',
        '========================================',
        'Message ID: 18f002bbb',
        'From: Synchrony Bank <alerts@synchrony.com>',
        'Date: Mon, 07 Dec 2026 11:00:00 -0800',
        'Subject: Your Payment Has Been Posted',
        '',
        'Thank you for your payment of $320.00 to your Amazon Store Card ending in 9123.',
        '========================================',
        'Message ID: 18f003ccc',
        'From: Synchrony Bank <alerts@syf.com>',
        'Date: Tue, 08 Dec 2026 07:30:00 -0800',
        'Subject: Merchant Credit Alert',
        '',
        'A return credit of $14.50 was posted to your Amazon Store Card ending in 9123.',
        'Merchant: AMZN Mktp US',
      ].join('\n')
    );

    fs.writeFileSync(
      amznPath,
      [
        'Message ID: 18f010ddd',
        'From: Amazon.com <shipment-tracking@amazon.com>',
        'Date: Mon, 07 Dec 2026 09:12:00 -0800',
        'Subject: Your Amazon.com order of "Organic Coffee Beans..." has shipped',
        '',
        'Order #112-1234567-8901234',
        'Payment Method: Amazon Prime Store Card ending in 9123',
        '',
        'Organic Coffee Beans Whole Bean 2lb',
        'Sold by: Amazon.com',
        'Qty: 1',
        '$22.00',
        '',
        'Anker USB-C Fast Charger 65W',
        'Qty: 1',
        '$21.50',
        '',
        'Estimated tax: $4.33',
        'Grand Total: $47.83',
        '========================================',
        'Message ID: 18f011eee',
        'From: Amazon.com <shipment-tracking@amazon.com>',
        'Date: Mon, 07 Dec 2026 14:00:00 -0800',
        'Subject: Out for delivery: Your Amazon package',
        '',
        'Order #112-1234567-8901234 is out for delivery today!',
        '========================================',
        'Message ID: 18f012fff',
        'From: Amazon.com <auto-confirm@amazon.com>',
        'Date: Tue, 08 Dec 2026 08:05:00 -0800',
        'Subject: Your Amazon.com order of "Nike Running Socks"',
        '',
        'Order #113-7654321-0001111',
        'Payment Method: Bilt Mastercard ending in 7702',
        '',
        'Nike Running Socks 6-Pack - $24.99',
        'Order Total: $27.49',
        '========================================',
        'Message ID: 18f013ggg',
        'From: Amazon.com <return@amazon.com>',
        'Date: Tue, 08 Dec 2026 07:20:00 -0800',
        'Subject: Your refund for Order #112-9999999-1111111',
        '',
        'Order #112-9999999-1111111',
        'Payment Method: Amazon Store Card ending in 9123',
        'CVS Vitamin D3 Supplements - $14.50',
        'Total refund: $14.50',
      ].join('\n')
    );

    fs.writeFileSync(
      walletPath,
      JSON.stringify([
        {
          date: '2026-12-07',
          description: 'Trader Joes #105',
          amount: 42.1,
          status: 'Purchase',
          account: 'Bilt Palladium (7702)',
        },
      ])
    );

    execFileSync(
      'python3',
      [
        parseGmailPy,
        '--synchrony-input',
        syfPath,
        '--amazon-input',
        amznPath,
        '--merge-with',
        walletPath,
        '--output',
        outPath,
      ],
      { encoding: 'utf8' }
    );

    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.length, 6);
    assert.equal(parsed[0].sourceId, 'gpay-plaid');
    assert.equal(parsed[1].sourceId, 'amazon-synchrony');
    assert.equal(parsed[1].amount, 47.83);
    assert.equal(parsed[1].account, 'amazon-synchrony');
    assert.equal(parsed[1].isRefund, false);

    assert.equal(parsed[2].sourceId, 'amazon-synchrony');
    assert.equal(parsed[2].amount, 14.5);
    assert.equal(parsed[2].isRefund, true);

    const storeShipment = parsed[3];
    assert.equal(storeShipment.sourceId, 'amazon-email');
    assert.equal(storeShipment.orderId, '112-1234567-8901234');
    assert.equal(storeShipment.account, 'amazon-synchrony');
    assert.equal(storeShipment.enrichOnly, undefined);
    assert.equal(storeShipment.items.length, 2);

    const biltOrder = parsed[4];
    assert.equal(biltOrder.sourceId, 'amazon-email');
    assert.equal(biltOrder.account, 'bilt');
    assert.equal(biltOrder.enrichOnly, true);

    const amznRefund = parsed[5];
    assert.equal(amznRefund.sourceId, 'amazon-email');
    assert.equal(amznRefund.isRefund, true);
    assert.equal(amznRefund.amount, 14.5);
  });
});

test('2. M1 + M2: auto-confirm@ is always enrichOnly, omitted payment defaults to enrichOnly, and same-order emails never double-count (S2, S3)', () => {
  withTempDir(dir => {
    const amznPath = path.join(dir, 'amazon_m1_m2.txt');
    const outPath = path.join(dir, 'parsed.json');
    const notesPath = path.join(dir, 'notes.json');
    fs.writeFileSync(notesPath, makeNotesJson());

    fs.writeFileSync(
      amznPath,
      [
        // S2: auto-confirm AND shipment for the same $50 order on Store Card
        'Message ID: m_autoconfirm_1',
        'From: Amazon.com <auto-confirm@amazon.com>',
        'Date: Mon, 07 Dec 2026 09:00:00 -0800',
        'Subject: Your Amazon.com order #112-5050505-5050505',
        '',
        'Order #112-5050505-5050505',
        'Payment Method: Amazon Prime Store Card ending in 9123',
        'Ceramic Pour Over Kettle - $50.00',
        'Order Total: $50.00',
        '========================================',
        'Message ID: m_shipment_1',
        'From: Amazon.com <shipment-tracking@amazon.com>',
        'Date: Mon, 07 Dec 2026 16:00:00 -0800',
        'Subject: Your Amazon.com order #112-5050505-5050505 has shipped',
        '',
        'Order #112-5050505-5050505',
        'Payment Method: Amazon Prime Store Card ending in 9123',
        'Ceramic Pour Over Kettle - $50.00',
        'Total for this shipment: $50.00',
        '========================================',
        // S3: shipment omitting payment method (actually paid on Bilt) -> MUST be enrichOnly by default
        'Message ID: m_omitted_card',
        'From: Amazon.com <shipment-tracking@amazon.com>',
        'Date: Tue, 08 Dec 2026 10:00:00 -0800',
        'Subject: Your Amazon.com order #112-2525252-2525252 has shipped',
        '',
        'Order #112-2525252-2525252',
        'USB Hub 4-Port - $25.00',
        'Total for this shipment: $25.00',
      ].join('\n')
    );

    execFileSync('python3', [parseGmailPy, '--amazon-input', amznPath, '--output', outPath]);
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].enrichOnly, true, 'auto-confirm@ must always be enrichOnly');
    assert.equal(parsed[1].enrichOnly, undefined, 'explicit Store Card shipment may insert');
    assert.equal(parsed[2].enrichOnly, true, 'omitted payment method must default to enrichOnly');

    // Reconcile all 3: auto-confirm skips (enrichOnly unmatched), shipment inserts ONCE ($50), omitted skips (enrichOnly unmatched)
    const plan = JSON.parse(
      execFileSync(
        'python3',
        [walletReconcilePy, '--input', outPath, '--notes-json', notesPath, '--reference-date', '2026-12-08'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(plan.insertedTransactions.length, 1);
    assert.equal(plan.insertedTransactions[0].amount, 50.0);
    assert.equal(plan.insertedTransactions[0].description, 'Amazon: Ceramic Pour Over Kettle');
    assert.equal(plan.summary.skippedEnrichOnly, 2);

    // Even if two explicit non-enrichOnly amazon-email rows for the SAME orderId+amount arrive, M1 orderId dedupe blocks double insert
    const dupOrderPath = path.join(dir, 'dup_order.json');
    fs.writeFileSync(
      dupOrderPath,
      JSON.stringify([
        {
          sourceId: 'amazon-email',
          externalId: 'amzn-112-5050505-5050505-a',
          orderId: '112-5050505-5050505',
          date: '2026-12-07',
          description: 'Amazon: Ceramic Pour Over Kettle',
          merchant: 'Amazon',
          amount: 50.0,
          account: 'amazon-synchrony',
        },
        {
          sourceId: 'amazon-email',
          externalId: 'amzn-112-5050505-5050505-b',
          orderId: '112-5050505-5050505',
          date: '2026-12-07',
          description: 'Amazon: Ceramic Pour Over Kettle',
          merchant: 'Amazon',
          amount: 50.0,
          account: 'amazon-synchrony',
        },
      ])
    );
    const planDup = JSON.parse(
      execFileSync(
        'python3',
        [walletReconcilePy, '--input', dupOrderPath, '--notes-json', notesPath, '--reference-date', '2026-12-08'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(planDup.insertedTransactions.length, 1);
    assert.equal(planDup.summary.skippedDuplicate, 1);
  });
});

test('3. M3: enrichOnly / email rows never tip-adjust or settle pending Google Wallet bank rows (S4, S4b)', () => {
  withTempDir(dir => {
    const txJsonPath = path.join(dir, 'txs.json');
    const notesPath = path.join(dir, 'notes.json');
    const inputPath = path.join(dir, 'emails.json');
    fs.writeFileSync(notesPath, makeNotesJson());

    // Sheet has two pending Google Wallet Amazon charges on Bilt 7702: $40.00 (Dec 6) and $30.00 (Dec 6)
    fs.writeFileSync(
      txJsonPath,
      JSON.stringify({
        values: [
          ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
          [
            'gpay-pending-40',
            '2026-12-06',
            'shopping',
            'shopping-amazon',
            '40.00',
            'expense',
            'AMZN Mktp US',
            'Google Wallet (Plaid) • Bilt Palladium (7702) • Pending',
            '["needs-review"]',
            'hash_gp40',
            'flexible',
            JSON.stringify({ sources: ['gpay-plaid'], account: 'bilt', provisional: true }),
          ],
          [
            'gpay-pending-30',
            '2026-12-06',
            'shopping',
            'shopping-amazon',
            '30.00',
            'expense',
            'AMZN Mktp US',
            'Google Wallet (Plaid) • Bilt Palladium (7702) • Pending',
            '["needs-review"]',
            'hash_gp30',
            'flexible',
            JSON.stringify({ sources: ['gpay-plaid'], account: 'bilt', provisional: true }),
          ],
        ],
      })
    );

    fs.writeFileSync(
      inputPath,
      JSON.stringify([
        // S4: $47.00 enrichOnly email is within +17.5% of $40.00 -> MUST NOT tip-adjust!
        {
          sourceId: 'amazon-email',
          externalId: 'amzn-tip-trap',
          orderId: '112-4040404-4040404',
          date: '2026-12-07',
          description: 'Amazon: Desk Lamp',
          merchant: 'Amazon',
          amount: 47.0,
          account: 'bilt',
          enrichOnly: true,
        },
        // S4b: $30.00 enrichOnly email matches Dec 6 pending gpay row -> enriches description, MUST NOT flip provisional=false or move date!
        {
          sourceId: 'amazon-email',
          externalId: 'amzn-pending-enrich',
          orderId: '112-3030303-3030303',
          date: '2026-12-08',
          description: 'Amazon: Nike Cap',
          merchant: 'Amazon',
          amount: 30.0,
          account: 'bilt',
          enrichOnly: true,
          items: [{ title: 'Nike Cap', price: 30.0, quantity: 1 }],
        },
      ])
    );

    const plan = JSON.parse(
      execFileSync(
        'python3',
        [
          walletReconcilePy,
          '--input',
          inputPath,
          '--transactions-json',
          txJsonPath,
          '--notes-json',
          notesPath,
          '--reference-date',
          '2026-12-08',
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(plan.summary.mergedTipAdjusted, 0, 'Email must never tip-adjust a pending gpay row');
    assert.equal(plan.summary.updatedPendingToSettled, 0, 'Email must never mark a pending gpay row settled');
    assert.equal(plan.summary.skippedEnrichOnly, 1, '$47 unmatched email must be skipped');
    assert.equal(plan.summary.mergedEnriched, 1);

    const enriched30 = plan.updateOps.find(u => u.id === 'gpay-pending-30');
    assert.ok(enriched30);
    assert.equal(enriched30.tx.description, 'Amazon: Nike Cap');
    assert.equal(enriched30.tx.date, '2026-12-06', 'Date of pending gpay row must not shift');
    assert.equal(enriched30.tx.meta.provisional, true, 'Pending gpay row must stay provisional until bank settles');
  });
});

test('4. M4: multi-shipment split order groups per shipment externalId so Synchrony charge claims exact shipment (S5)', () => {
  withTempDir(dir => {
    const txJsonPath = path.join(dir, 'txs.json');
    const notesPath = path.join(dir, 'notes.json');
    const inputPath = path.join(dir, 'syf_ship1.json');
    fs.writeFileSync(notesPath, makeNotesJson());

    // Two shipments sharing orderId 112-7777777-7777777:
    //   Shipment 1 ($30.00 = $12 + $18), Shipment 2 ($20.00)
    fs.writeFileSync(
      txJsonPath,
      JSON.stringify({
        values: [
          ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
          [
            's1-p1',
            '2026-12-06',
            'groceries',
            'groceries-supermarket',
            '12.00',
            'expense',
            'Amazon: Tea Bags',
            'Amazon Order Email',
            '[]',
            'hs1p1',
            'flexible',
            JSON.stringify({
              sources: ['amazon-email'],
              externalIds: { 'amazon-email': 'amzn-ship1#split-1' },
              orderId: '112-7777777-7777777',
              account: 'amazon-synchrony',
            }),
          ],
          [
            's1-p2',
            '2026-12-06',
            'healthcare',
            'healthcare-pharmacy',
            '18.00',
            'expense',
            'Amazon: Bandages',
            'Amazon Order Email',
            '[]',
            'hs1p2',
            'flexible',
            JSON.stringify({
              sources: ['amazon-email'],
              externalIds: { 'amazon-email': 'amzn-ship1#split-2' },
              orderId: '112-7777777-7777777',
              account: 'amazon-synchrony',
            }),
          ],
          [
            's2-p1',
            '2026-12-07',
            'shopping',
            'shopping-amazon',
            '20.00',
            'expense',
            'Amazon: Notebook',
            'Amazon Order Email',
            '[]',
            'hs2p1',
            'flexible',
            JSON.stringify({
              sources: ['amazon-email'],
              externalIds: { 'amazon-email': 'amzn-ship2' },
              orderId: '112-7777777-7777777',
              account: 'amazon-synchrony',
            }),
          ],
        ],
      })
    );

    fs.writeFileSync(
      inputPath,
      JSON.stringify([
        {
          sourceId: 'amazon-synchrony',
          externalId: 'syf-ship1-charge',
          date: '2026-12-07',
          description: 'AMZN Mktp US',
          merchant: 'Amazon',
          amount: 30.0,
          account: 'amazon-synchrony',
        },
      ])
    );

    const plan = JSON.parse(
      execFileSync(
        'python3',
        [
          walletReconcilePy,
          '--input',
          inputPath,
          '--transactions-json',
          txJsonPath,
          '--notes-json',
          notesPath,
          '--reference-date',
          '2026-12-08',
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(plan.summary.mergedEnriched, 1);
    assert.equal(plan.insertedTransactions.length, 0, 'Must not insert duplicate $30 Synchrony row');
    assert.equal(plan.updateOps.length, 2);
    assert.deepEqual(
      plan.updateOps.map(u => u.id).sort(),
      ['s1-p1', 's1-p2']
    );
  });
});

test('5. M5 + M6 + I1 + I2 + I3 + I7 + I11: Synchrony available-credit trap, non-Amazon Synchrony skip, body dividers, Gmail API JSON, payment guard, Sept date, discount skip, missing --merge-with', () => {
  withTempDir(dir => {
    // S6 + S6b + S10: Synchrony text with "Available credit of $4,120.00", "Payment due on 01/15/2027", Sept date, and Lowe's card
    const syfPath = path.join(dir, 'syf_edges.txt');
    fs.writeFileSync(
      syfPath,
      [
        'Message ID: syf_avail_credit',
        'From: Synchrony Bank <alerts@synchrony.com>',
        'Date: Sat, 05 Sep 2026 10:00:00 -0700',
        'Subject: Purchase Alert',
        '',
        'A purchase of $47.83 was made on your Amazon Prime Store Card ending in 9123.',
        'Transaction Date: Sept 5, 2026',
        'Merchant: AMZN Mktp US',
        'Your available credit of $4,120.00 remains.',
        'Payment due on 01/15/2027.',
        '========================================',
        'Message ID: syf_lowes_skip',
        'From: Synchrony Bank <alerts@synchrony.com>',
        'Date: Sat, 05 Sep 2026 12:00:00 -0700',
        'Subject: Purchase Alert',
        '',
        'A purchase of $88.00 was made on your Lowes Advantage Card ending in 5555.',
        'Merchant: LOWES #1234',
      ].join('\n')
    );

    const syfOut = JSON.parse(
      execFileSync('python3', [parseGmailPy, '--synchrony-input', syfPath], { encoding: 'utf8' })
    );
    assert.equal(syfOut.length, 1, 'Lowe\'s Synchrony alert must be skipped (I1)');
    assert.equal(syfOut[0].amount, 47.83);
    assert.equal(syfOut[0].isRefund, false, 'Available credit must NOT flip purchase to Refund (M5)');
    assert.equal(syfOut[0].date, '2026-09-05', 'Sept 5, 2026 must parse cleanly and ignore Payment due on 01/15/2027 (I3)');

    // S7 + S8/8b/8c + S9: Body =====/----- dividers, "purchase" + ZIP+4 -4359, "Discover more deals", Store Card promo footer vs Bilt 7702, coupon -$5
    const amznDividersPath = path.join(dir, 'amzn_dividers.txt');
    fs.writeFileSync(
      amznDividersPath,
      [
        'Message ID: amzn_div_1',
        'From: Amazon.com <shipment-tracking@amazon.com>',
        'Date: Mon, 07 Dec 2026 10:00:00 -0800',
        'Subject: Your Amazon.com order has shipped',
        '',
        'Thank you for your purchase! Shipping to Bothell, WA 98011-4359.',
        '========================================',
        'Order #112-1111111-1111111',
        'Payment Method: Amazon Prime Store Card ending in 9123',
        '----------------------------------------',
        'Stainless Steel Mixing Bowls - $35.00',
        'Coupon savings -$5.00',
        'Grand Total: $30.00',
        'Discover more deals at amazon.com!',
        '========================================',
        'Message ID: amzn_div_2',
        'From: Amazon.com <shipment-tracking@amazon.com>',
        'Date: Mon, 07 Dec 2026 11:00:00 -0800',
        'Subject: Your Amazon.com order has shipped',
        '',
        'Order #112-2222222-2222222',
        'Payment Method: Mastercard ending in 7702',
        'LED Desk Lamp - $29.99',
        'Grand Total: $29.99',
        'Earn 5% back with the Amazon Prime Store Card!',
      ].join('\n')
    );

    const amznDivOut = JSON.parse(
      execFileSync('python3', [parseGmailPy, '--amazon-input', amznDividersPath], { encoding: 'utf8' })
    );
    assert.equal(amznDivOut.length, 2, 'Body =====/----- dividers must NOT drop messages (M6)');
    assert.equal(amznDivOut[0].account, 'amazon-synchrony', '"purchase" + ZIP 98011-4359 + "Discover more deals" must not trigger chase/wells fargo/discover (I2)');
    assert.equal(amznDivOut[0].enrichOnly, undefined);
    assert.equal(amznDivOut[0].items.length, 1, 'Coupon savings -$5.00 must NOT be extracted as an item (I7)');
    assert.equal(amznDivOut[0].items[0].title, 'Stainless Steel Mixing Bowls');

    assert.equal(amznDivOut[1].account, 'bilt', 'Explicit Mastercard 7702 must win over Store Card promo footer (I2)');
    assert.equal(amznDivOut[1].enrichOnly, true);

    // Gmail REST API `--json` fixture (synchrony + shipment + refund)
    const gmailApiPath = path.join(dir, 'gmail_api.json');
    fs.writeFileSync(
      gmailApiPath,
      JSON.stringify({
        messages: [
          {
            id: '193a1b2c3d4e5f01',
            payload: {
              headers: [
                { name: 'From', value: 'Synchrony Bank <alerts@synchrony.com>' },
                { name: 'Subject', value: 'Amazon Store Card Purchase Alert' },
                { name: 'Date', value: 'Tue, 08 Dec 2026 08:10:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: b64url(
                      'A purchase of $19.99 was made on your Amazon Store Card ending in 9123.\nMerchant: AMZN Mktp US\nTransaction Date: 12/08/2026'
                    ),
                  },
                },
              ],
            },
          },
          {
            id: '193a1b2c3d4e5f02',
            payload: {
              headers: [
                { name: 'From', value: 'Amazon.com <shipment-tracking@amazon.com>' },
                { name: 'Subject', value: 'Your Amazon.com order has shipped' },
                { name: 'Date', value: 'Tue, 08 Dec 2026 08:15:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/html',
                  body: {
                    data: b64url(
                      '<p>Order #112-8888888-8888888</p><p>Payment Method: Amazon Store Card ending in 9123</p><p>Anker Braided Cable - $19.99</p><p>Grand Total: $19.99</p>'
                    ),
                  },
                },
              ],
            },
          },
        ],
      })
    );

    const apiOut = JSON.parse(
      execFileSync('python3', [parseGmailPy, '--input', gmailApiPath], { encoding: 'utf8' })
    );
    assert.equal(apiOut.length, 2);
    assert.equal(apiOut[0].externalId, 'syf-email-193a1b2c3d4e5f01');
    assert.equal(apiOut[1].externalId, 'amzn-112-8888888-8888888-193a1b2c3d');
    assert.equal(apiOut[1].description, 'Amazon: Anker Braided Cable');

    // I11: missing --merge-with must fail fast with exit code 2
    const badMerge = spawnSync('python3', [
      parseGmailPy,
      '--input',
      gmailApiPath,
      '--merge-with',
      path.join(dir, 'does_not_exist.json'),
    ]);
    assert.equal(badMerge.status, 2);
  });
});

test('6. M7/S-M5 + I4 + I9 + S-M1..S-M4: malicious __meta_workspace_config__ blocked, LLM category enum validated, distinct externalId preserved, and ingest_transactions.py safety gates enforced', () => {
  withTempDir(dir => {
    const notesPath = path.join(dir, 'notes_malicious.json');
    const txJsonPath = path.join(dir, 'txs.json');
    const inPath = path.join(dir, 'in.json');

    // Malicious __meta_workspace_config__ trying to inject ReDoS + hijack all spend into transfers
    fs.writeFileSync(
      notesPath,
      makeNotesJson([
        [
          '__meta_workspace_config__',
          JSON.stringify({
            text: JSON.stringify({
              creditCardPayoffPatterns: ['.*'],
              biltHousingRules: [{ pattern: '(a+)+$', type: 'transfer', category: 'transfers' }],
              sourceId: 'hijacked-source',
              accountMap: {
                '9123': { label: 'amazon-synchrony', displayName: 'Amazon Store Card (9123)' },
                badkey: { label: 'should-be-ignored' },
              },
            }),
            updatedAt: '2026-12-08T00:00:00Z',
          }),
        ],
      ])
    );

    // Existing sheet already has a $12.00 Synchrony charge with externalId syf-charge-1
    fs.writeFileSync(
      txJsonPath,
      JSON.stringify({
        values: [
          ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
          [
            'tx-syf-1',
            '2026-12-08',
            'shopping',
            'shopping-amazon',
            '12.00',
            'expense',
            'AMZN Mktp US',
            'Synchrony Email Alert',
            '["needs-review"]',
            // Exact hash of 2026-12-08|amzn mktp us|12.00|expense will be checked; let's put alias/real hash via first run or compute
            'placeholder_hash',
            'flexible',
            JSON.stringify({
              sources: ['amazon-synchrony'],
              externalIds: { 'amazon-synchrony': 'syf-charge-1' },
              account: 'amazon-synchrony',
            }),
          ],
        ],
      })
    );

    fs.writeFileSync(
      inPath,
      JSON.stringify([
        // Input 1: Normal purchase (must NOT be hijacked into transfer by malicious workspaceConfig)
        // Also tests I9: prompt-injected bogus category must be rejected
        {
          sourceId: 'amazon-email',
          externalId: 'amzn-enum-test',
          orderId: '112-9090909-9090909',
          date: '2026-12-08',
          description: 'Amazon: Ceramic Mug',
          merchant: 'Amazon',
          amount: 18.5,
          account: 'amazon-synchrony',
          items: [
            {
              title: 'Ceramic Mug',
              price: 18.5,
              quantity: 1,
              category: 'HACKED_INJECTED_CATEGORY',
              subCategory: 'bad sub; drop',
              categorizedBy: 'llm',
            },
          ],
        },
        // Input 2: I4 — 2nd genuine $12.00 Synchrony charge on same day with DIFFERENT externalId
        {
          sourceId: 'amazon-synchrony',
          externalId: 'syf-charge-2',
          date: '2026-12-08',
          description: 'AMZN Mktp US',
          merchant: 'Amazon',
          amount: 12.0,
          account: 'amazon-synchrony',
        },
      ])
    );

    const runRes = spawnSync(
      'python3',
      [
        walletReconcilePy,
        '--input',
        inPath,
        '--transactions-json',
        txJsonPath,
        '--notes-json',
        notesPath,
        '--reference-date',
        '2026-12-08',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(runRes.status, 0, runRes.stderr);
    assert.match(runRes.stderr, /Ignored non-allowlisted __meta_workspace_config__ keys/);

    const plan = JSON.parse(runRes.stdout);
    assert.equal(plan.insertedTransactions.length, 2);
    const mugTx = plan.insertedTransactions[0];
    assert.equal(mugTx.type, 'expense', 'Malicious creditCardPayoffPatterns:[".*"] must be ignored (M7)');
    assert.equal(mugTx.category, 'shopping', 'Injected category must be rejected and fall back to canonical shopping-amazon (I9)');
    assert.equal(mugTx.subCategory, 'shopping-amazon');

    const secondCharge = plan.insertedTransactions[1];
    assert.equal(secondCharge.amount, 12.0, 'Distinct externalId 2nd identical charge must NOT be silently dropped (I4)');
    assert.ok(secondCharge.labels.includes('needs-review'));

    // Verify S-M1..S-M3 on ingest_transactions.py: no inline "-e", no dict(os.environ), runner file exists
    const ingestPySrc = fs.readFileSync(ingestCliPy, 'utf8');
    assert.ok(!ingestPySrc.includes('"-e"'), 'ingest_transactions.py must not use inline node -e (S-M1)');
    assert.ok(!ingestPySrc.includes('dict(os.environ)'), 'ingest_transactions.py must use an env allowlist (S-M3)');
    assert.ok(fs.existsSync(ingestRunnerMjs), 'Checked-in ingest_runner.mjs must exist (S-M1)');

    // Verify S-M4: live --spreadsheet-id write without --apply is rejected
    const noApply = spawnSync(
      'python3',
      [
        ingestCliPy,
        '--spreadsheet-id',
        'sheet123',
        '--access-token',
        'dummy-token',
        '--skip-llm',
      ],
      {
        input: JSON.stringify([{ date: '2026-12-08', description: 'Coffee', amount: 5.0 }]),
        encoding: 'utf8',
      }
    );
    assert.equal(noApply.status, 1);
    assert.match(noApply.stderr, /require explicit `--apply`/);
  });
});

test('7. End-to-end Option A fixture dry run: net inserted dollars == exact sum of Synchrony + gpay charges with readable product names', () => {
  withTempDir(dir => {
    const walletPath = path.join(dir, 'wallet.json');
    const syfPath = path.join(dir, 'syf.json');
    const amznPath = path.join(dir, 'amzn.json');
    const unifiedPath = path.join(dir, 'unified.json');
    const notesPath = path.join(dir, 'notes.json');
    fs.writeFileSync(notesPath, makeNotesJson());

    // Google Wallet: $42.10 Trader Joes (Bilt 7702) + $27.49 AMZN Mktp US (Bilt 7702) = $69.59
    fs.writeFileSync(
      walletPath,
      JSON.stringify([
        {
          date: '2026-12-07',
          description: 'Trader Joes #105',
          amount: 42.1,
          status: 'Purchase',
          account: 'Bilt Palladium (7702)',
        },
        {
          date: '2026-12-07',
          description: 'AMZN Mktp US*9X8Y',
          amount: 27.49,
          status: 'Purchase',
          account: 'Bilt Palladium (7702)',
        },
      ])
    );

    // Synchrony Gmail API JSON: $47.83 Amazon Store Card purchase
    fs.writeFileSync(
      syfPath,
      JSON.stringify({
        messages: [
          {
            id: 'syf_e2e_1',
            payload: {
              headers: [
                { name: 'From', value: 'Synchrony Bank <alerts@synchrony.com>' },
                { name: 'Subject', value: 'Amazon Store Card Purchase Alert' },
                { name: 'Date', value: 'Mon, 07 Dec 2026 09:15:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: b64url(
                      'A purchase of $47.83 was made on your Amazon Prime Store Card ending in 9123.\nMerchant: AMZN Mktp US\nTransaction Date: 12/07/2026\nAvailable credit of $4,500.00'
                    ),
                  },
                },
              ],
            },
          },
        ],
      })
    );

    // Amazon Gmail API JSON:
    //  - Order confirm + Shipment for $47.83 (Store Card, 2 items in different categories)
    //  - Shipment for $27.49 (Bilt 7702 -> enriches gpay row!)
    //  - Unmatched shipment omitting payment method ($15.00 -> enrichOnly skipped!)
    fs.writeFileSync(
      amznPath,
      JSON.stringify({
        messages: [
          {
            id: 'amzn_e2e_confirm',
            payload: {
              headers: [
                { name: 'From', value: 'Amazon.com <auto-confirm@amazon.com>' },
                { name: 'Subject', value: 'Your Amazon.com order #112-1234567-8901234' },
                { name: 'Date', value: 'Mon, 07 Dec 2026 09:00:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: b64url(
                      'Order #112-1234567-8901234\nPayment Method: Amazon Prime Store Card ending in 9123\nWhole Foods Organic Coffee - $22.00\nNike Cap - $21.50\nGrand Total: $47.83'
                    ),
                  },
                },
              ],
            },
          },
          {
            id: 'amzn_e2e_ship',
            payload: {
              headers: [
                { name: 'From', value: 'Amazon.com <shipment-tracking@amazon.com>' },
                { name: 'Subject', value: 'Your Amazon.com order has shipped' },
                { name: 'Date', value: 'Mon, 07 Dec 2026 14:00:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: b64url(
                      'Order #112-1234567-8901234\nPayment Method: Amazon Prime Store Card ending in 9123\nWhole Foods Organic Coffee - $22.00\nNike Cap - $21.50\nGrand Total: $47.83'
                    ),
                  },
                },
              ],
            },
          },
          {
            id: 'amzn_e2e_bilt',
            payload: {
              headers: [
                { name: 'From', value: 'Amazon.com <shipment-tracking@amazon.com>' },
                { name: 'Subject', value: 'Your Amazon.com order has shipped' },
                { name: 'Date', value: 'Mon, 07 Dec 2026 15:00:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: b64url(
                      'Order #113-7654321-0001111\nPayment Method: Bilt Mastercard ending in 7702\nNike Running Socks - $24.99\nGrand Total: $27.49'
                    ),
                  },
                },
              ],
            },
          },
          {
            id: 'amzn_e2e_unmatched',
            payload: {
              headers: [
                { name: 'From', value: 'Amazon.com <shipment-tracking@amazon.com>' },
                { name: 'Subject', value: 'Your Amazon.com order has shipped' },
                { name: 'Date', value: 'Mon, 07 Dec 2026 16:00:00 -0800' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: {
                    data: b64url('Order #113-0000001-0000001\nUSB Cable - $15.00\nGrand Total: $15.00'),
                  },
                },
              ],
            },
          },
        ],
      })
    );

    execFileSync('python3', [
      parseGmailPy,
      '--synchrony-input',
      syfPath,
      '--amazon-input',
      amznPath,
      '--merge-with',
      walletPath,
      '--output',
      unifiedPath,
    ]);

    const plan = JSON.parse(
      execFileSync(
        'python3',
        [walletReconcilePy, '--input', unifiedPath, '--notes-json', notesPath, '--reference-date', '2026-12-08'],
        { encoding: 'utf8' }
      )
    );

    // Exact dollar conservation: $42.10 + $27.49 + $47.83 = $117.42 (zero double counting!)
    const netInsertedCents = Math.round(
      plan.insertedTransactions.reduce((sum, tx) => sum + tx.amount, 0) * 100
    );
    assert.equal(netInsertedCents, 11742);
    assert.equal(plan.summary.insertedFlagged, 0);
    assert.equal(plan.summary.inserted, plan.insertedTransactions.length);

    // Verify product names appear directly in descriptions
    const descs = plan.insertedTransactions.map(t => t.description);
    assert.ok(descs.includes('Amazon: Nike Running Socks'));
    assert.ok(descs.includes('Amazon: Whole Foods Organic Coffee'));
    assert.ok(descs.includes('Amazon: Nike Cap'));
  });
});
