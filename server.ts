import express from 'express';
import Database from 'better-sqlite3';
import { createServer as createViteServer } from 'vite';

const app = express();
const PORT = 3000;

app.use(express.json());

// Initialize DB
const db = new Database('property_funds.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS lenders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    priority TEXT DEFAULT 'Medium',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lender_id INTEGER NOT NULL,
    type TEXT NOT NULL, -- 'RECEIPT', 'SET_OFF', 'REPAYMENT'
    amount REAL NOT NULL,
    date TEXT NOT NULL,
    mode TEXT,
    notes TEXT,
    FOREIGN KEY(lender_id) REFERENCES lenders(id)
  );

  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    date TEXT NOT NULL,
    notes TEXT
  );
`);

// API Routes

// Dashboard Stats
app.get('/api/dashboard', (req, res) => {
  try {
    const stats = db.prepare(`
      SELECT 
        SUM(CASE WHEN type = 'RECEIPT' THEN amount ELSE 0 END) as totalReceipts,
        SUM(CASE WHEN type = 'SET_OFF' THEN amount ELSE 0 END) as totalSetOffs,
        SUM(CASE WHEN type = 'REPAYMENT' THEN amount ELSE 0 END) as totalRepayments
      FROM transactions
    `).get() as any;

    const expenses = db.prepare(`SELECT SUM(amount) as totalExpenses FROM expenses`).get() as any;

    const lenders = db.prepare(`
      SELECT 
        l.id, l.name, l.priority,
        SUM(CASE WHEN t.type = 'RECEIPT' THEN t.amount ELSE 0 END) as receipts,
        SUM(CASE WHEN t.type = 'SET_OFF' THEN t.amount ELSE 0 END) as setOffs,
        SUM(CASE WHEN t.type = 'REPAYMENT' THEN t.amount ELSE 0 END) as repayments
      FROM lenders l
      LEFT JOIN transactions t ON l.id = t.lender_id
      GROUP BY l.id
    `).all() as any[];

    const formattedLenders = lenders.map(l => ({
      ...l,
      receipts: l.receipts || 0,
      setOffs: l.setOffs || 0,
      repayments: l.repayments || 0,
      netPayable: (l.receipts || 0) - (l.setOffs || 0) - (l.repayments || 0)
    })).sort((a, b) => {
      const priorityWeight: Record<string, number> = { 'High': 3, 'Medium': 2, 'Low': 1 };
      return (priorityWeight[b.priority] || 0) - (priorityWeight[a.priority] || 0);
    });

    res.json({
      stats: {
        totalReceipts: stats.totalReceipts || 0,
        totalSetOffs: stats.totalSetOffs || 0,
        totalRepayments: stats.totalRepayments || 0,
        netPayable: (stats.totalReceipts || 0) - (stats.totalSetOffs || 0) - (stats.totalRepayments || 0),
        totalExpenses: expenses.totalExpenses || 0
      },
      lenders: formattedLenders
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch dashboard stats' });
  }
});

// Lenders
app.get('/api/lenders', (req, res) => {
  try {
    const lenders = db.prepare('SELECT * FROM lenders ORDER BY created_at DESC').all();
    res.json(lenders);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch lenders' });
  }
});

app.post('/api/lenders', (req, res) => {
  try {
    const { name, priority } = req.body;
    const stmt = db.prepare('INSERT INTO lenders (name, priority) VALUES (?, ?)');
    const info = stmt.run(name, priority || 'Medium');
    res.json({ id: info.lastInsertRowid, name, priority });
  } catch (error) {
    res.status(500).json({ error: 'Failed to add lender' });
  }
});

// Transactions
app.get('/api/transactions', (req, res) => {
  try {
    const transactions = db.prepare(`
      SELECT t.*, l.name as lender_name 
      FROM transactions t
      JOIN lenders l ON t.lender_id = l.id
      ORDER BY t.date DESC, t.id DESC
    `).all();
    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

app.post('/api/transactions', (req, res) => {
  try {
    const { lender_id, type, amount, date, mode, notes } = req.body;
    const stmt = db.prepare('INSERT INTO transactions (lender_id, type, amount, date, mode, notes) VALUES (?, ?, ?, ?, ?, ?)');
    const info = stmt.run(lender_id, type, amount, date, mode, notes);
    res.json({ id: info.lastInsertRowid });
  } catch (error) {
    res.status(500).json({ error: 'Failed to add transaction' });
  }
});

app.put('/api/transactions/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { lender_id, type, amount, date, mode, notes } = req.body;
    const stmt = db.prepare('UPDATE transactions SET lender_id = ?, type = ?, amount = ?, date = ?, mode = ?, notes = ? WHERE id = ?');
    stmt.run(lender_id, type, amount, date, mode, notes, id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update transaction' });
  }
});

app.delete('/api/transactions/:id', (req, res) => {
  try {
    const { id } = req.params;
    db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete transaction' });
  }
});

app.get('/api/backup', (req, res) => {
  try {
    const lenders = db.prepare('SELECT * FROM lenders').all();
    const transactions = db.prepare('SELECT * FROM transactions').all();
    const expenses = db.prepare('SELECT * FROM expenses').all();
    res.json({ lenders, transactions, expenses });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch backup data' });
  }
});

app.post('/api/import', (req, res) => {
  const { lenders, transactions, expenses } = req.body;
  const transaction = db.transaction(() => {
    // Clear existing data
    db.prepare('DELETE FROM transactions').run();
    db.prepare('DELETE FROM lenders').run();
    db.prepare('DELETE FROM expenses').run();

    // Insert Lenders
    const lenderStmt = db.prepare('INSERT INTO lenders (id, name, priority) VALUES (?, ?, ?)');
    for (const l of lenders) {
      lenderStmt.run(l.id, l.name, l.priority);
    }

    // Insert Transactions
    const txStmt = db.prepare('INSERT INTO transactions (id, lender_id, type, amount, date, mode, notes) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const t of transactions) {
      txStmt.run(t.id, t.lender_id, t.type, t.amount, t.date, t.mode, t.notes);
    }

    // Insert Expenses
    const expStmt = db.prepare('INSERT INTO expenses (id, category, amount, date, notes) VALUES (?, ?, ?, ?, ?)');
    for (const e of expenses) {
      expStmt.run(e.id, e.category, e.amount, e.date, e.notes);
    }
  });

  try {
    transaction();
    res.json({ success: true });
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ error: 'Failed to import data' });
  }
});

// Expenses
app.get('/api/expenses', (req, res) => {
  try {
    const expenses = db.prepare('SELECT * FROM expenses ORDER BY date DESC, id DESC').all();
    res.json(expenses);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch expenses' });
  }
});

app.post('/api/expenses', (req, res) => {
  try {
    const { category, amount, date, notes } = req.body;
    const stmt = db.prepare('INSERT INTO expenses (category, amount, date, notes) VALUES (?, ?, ?, ?)');
    const info = stmt.run(category, amount, date, notes);
    res.json({ id: info.lastInsertRowid });
  } catch (error) {
    res.status(500).json({ error: 'Failed to add expense' });
  }
});

app.put('/api/expenses/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { category, amount, date, notes } = req.body;
    const stmt = db.prepare('UPDATE expenses SET category = ?, amount = ?, date = ?, notes = ? WHERE id = ?');
    stmt.run(category, amount, date, notes, id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update expense' });
  }
});

app.delete('/api/expenses/:id', (req, res) => {
  try {
    const { id } = req.params;
    db.prepare('DELETE FROM expenses WHERE id = ?').run(id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete expense' });
  }
});

// Export Data to CSV (User-friendly for Google Sheets/Excel)
app.get('/api/export/csv', (req, res) => {
  try {
    const lenders = db.prepare(`
      SELECT 
        l.name, l.priority,
        SUM(CASE WHEN t.type = 'RECEIPT' THEN t.amount ELSE 0 END) as receipts,
        SUM(CASE WHEN t.type = 'SET_OFF' THEN t.amount ELSE 0 END) as setOffs,
        SUM(CASE WHEN t.type = 'REPAYMENT' THEN t.amount ELSE 0 END) as repayments
      FROM lenders l
      LEFT JOIN transactions t ON l.id = t.lender_id
      GROUP BY l.id
    `).all() as any[];

    const transactions = db.prepare(`
      SELECT t.date, l.name as lender, t.type, t.amount, t.mode, t.notes
      FROM transactions t
      JOIN lenders l ON t.lender_id = l.id
      ORDER BY t.date DESC
    `).all() as any[];

    const expenses = db.prepare(`SELECT * FROM expenses ORDER BY date DESC`).all() as any[];

    let csvContent = "--- LENDERS SUMMARY ---\n";
    csvContent += "Lender Name,Priority,Receipts,Set-offs,Repayments,Net Payable\n";
    lenders.forEach(l => {
      csvContent += `"${l.name}","${l.priority}",${l.receipts},${l.setOffs},${l.repayments},${l.receipts - l.setOffs - l.repayments}\n`;
    });

    csvContent += "\n--- TRANSACTIONS ---\n";
    csvContent += "Date,Lender,Type,Amount,Mode,Notes\n";
    transactions.forEach(t => {
      csvContent += `"${t.date}","${t.lender}","${t.type}",${t.amount},"${t.mode}","${(t.notes || '').replace(/"/g, '""')}"\n`;
    });

    csvContent += "\n--- EXPENSES ---\n";
    csvContent += "Date,Category,Amount,Notes\n";
    expenses.forEach(e => {
      csvContent += `"${e.date}","${e.category}",${e.amount},"${(e.notes || '').replace(/"/g, '""')}"\n`;
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=Property_Fund_Backup_${new Date().toISOString().split('T')[0]}.csv`);
    res.send(csvContent);
  } catch (error) {
    res.status(500).json({ error: 'Failed to generate export' });
  }
});

// Vite middleware for development
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static('dist'));
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
