const path = require('node:path');
const express = require('express');
const dotenv = require('dotenv');
const { MongoClient } = require('mongodb');
const { parse } = require('csv-parse/sync');

dotenv.config();

const app = express();
const port = Number(process.env.PORT) || 3000;
const client = new MongoClient(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017');
const databaseName = process.env.MONGODB_DB || 'paint_dashboard';
const numericFields = new Set([
  'price_per_unit', 'min_order_qty', 'lead_time_days', 'vendor_rating',
  'selling_price_mrp', 'past_units_sold', 'past_revenue', 'past_cost',
  'past_profit', 'past_profit_percent', 'forecast_next_month_units',
  'forecast_next_month_revenue', 'forecast_next_month_profit',
  'forecast_next_month_profit_percent'
]);

app.use(express.json({ limit: '20mb' }));

function getCollections() {
  const database = client.db(databaseName);
  return {
    records: database.collection('records'),
    metadata: database.collection('dataset_metadata')
  };
}

app.get('/api/records', async (req, res, next) => {
  try {
    const { records, metadata } = getCollections();
    const savedRecords = await records.find({}, { projection: { _id: 0 } }).toArray();
    const dataset = await metadata.findOne({ _id: 'current' });
    res.json({ records: savedRecords, fileName: dataset?.fileName || '' });
  } catch (error) {
    next(error);
  }
});

app.post('/api/datasets/import', async (req, res, next) => {
  try {
    const { fileName, csvText } = req.body || {};
    if (typeof csvText !== 'string' || !csvText.trim()) {
      return res.status(400).json({ error: 'CSV content is required.' });
    }

    let rows;
    try {
      rows = parse(csvText, {
        bom: true,
        columns: headers => headers.map(header => header.trim()),
        skip_empty_lines: true,
        trim: true,
        cast(value, context) {
          if (numericFields.has(context.column) && value !== '') {
            const number = Number(value);
            if (!Number.isFinite(number)) throw new Error(`Invalid number in column "${context.column}".`);
            return number;
          }
          return value;
        }
      });
    } catch (error) {
      return res.status(400).json({ error: `Invalid CSV: ${error.message}` });
    }

    if (!rows.length) return res.status(400).json({ error: 'CSV must contain at least one data row.' });
    const requiredFields = ['record_id', 'product_name', 'category'];
    const headers = Object.keys(rows[0]);
    const missingFields = requiredFields.filter(field => !headers.includes(field));
    if (missingFields.length) {
      return res.status(400).json({ error: `CSV is missing required columns: ${missingFields.join(', ')}.` });
    }

    const seenIds = new Set();
    for (const row of rows) {
      row.record_id = String(row.record_id || '').trim();
      if (!row.record_id || !String(row.product_name || '').trim() || !String(row.category || '').trim()) {
        return res.status(400).json({ error: 'Every row must include record_id, product_name, and category.' });
      }
      if (seenIds.has(row.record_id)) {
        return res.status(400).json({ error: `Duplicate record_id: ${row.record_id}.` });
      }
      seenIds.add(row.record_id);
    }

    const { records, metadata } = getCollections();
    await records.createIndex({ record_id: 1 }, { unique: true });
    await records.bulkWrite(rows.map(record => ({
      replaceOne: {
        filter: { record_id: record.record_id },
        replacement: record,
        upsert: true
      }
    })), { ordered: true });
    await records.deleteMany({ record_id: { $nin: rows.map(record => record.record_id) } });
    await metadata.updateOne(
      { _id: 'current' },
      { $set: { fileName: path.basename(String(fileName || 'uploaded.csv')), rowCount: rows.length, updatedAt: new Date() } },
      { upsert: true }
    );

    res.json({ records: rows, count: rows.length });
  } catch (error) {
    next(error);
  }
});

app.use(express.static(__dirname));

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ error: 'Server or MongoDB error. Check the server logs and MongoDB connection.' });
});

async function start() {
  await client.connect();
  console.log(`Connected to MongoDB database "${databaseName}".`);
  app.listen(port, () => console.log(`Dashboard ready at http://localhost:${port}`));
}

start().catch(error => {
  console.error('Could not connect to MongoDB:', error.message);
  process.exitCode = 1;
});
