// Turns pasted menu text into categories + items.
//   Burgers                      <- a line with no price = a category (a leading "#" is fine too)
//   Classic Burger - 12.50 - Beef, cheddar, pickles
//   Fries $4 | Hand cut
//   Milkshake 6.00
// Price = the first number with a decimal point or a $ sign, else the first standalone number. Returns { categories: [{name, items:[{name,description,price_cents}]}] }.
function parseMenu(text) {
  const out = []; let cur = null;
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 400);
  for (let line of lines) {
    line = line.replace(/^[#*•\-–]+\s*/, '');
    const m = line.match(/^(.*?)\s*[-–—|:]*\s*\$?\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:[-–—|:,]\s*(.*))?$/);
    const priced = m && m[1] && m[1].replace(/[^A-Za-z]/g, '').length >= 2 && (/\$/.test(line) || /\d\.\d/.test(line) || /\s\d{1,3}(\s|$|[-–—|:,])/.test(line));
    if (priced) {
      const price = Math.round(Number(m[2]) * 100);
      if (!(price >= 50 && price <= 100000)) continue;
      if (!cur) { cur = { name: 'Menu', items: [] }; out.push(cur); }
      cur.items.push({ name: m[1].replace(/[\s\-–—|:.]+$/, '').slice(0, 80), description: (m[3] || '').slice(0, 300), price_cents: price });
    } else if (line.length <= 60) {
      cur = { name: line.replace(/[:\s]+$/, ''), items: [] }; out.push(cur);
    }
  }
  return { categories: out.filter((c) => c.items.length) };
}
module.exports = { parseMenu };
