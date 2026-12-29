const test = require('node:test');
const assert = require('node:assert/strict');
const csv = require('../csv.js');

test('csv.stringify quotes commas, quotes and newlines and writes a trailing newline', () => {
  const text = csv.stringify([
    ['id', 'name', 'note'],
    ['a', 'plain', ''],
    ['b', 'has, comma', 'say "hi"'],
    ['c', 'line\nbreak', 'crlf\r\ninside']
  ]);
  assert.equal(text, 'id,name,note\na,plain,\nb,"has, comma","say ""hi"""\nc,"line\nbreak","crlf\r\ninside"\n');
});

test('csv.parse round-trips tricky cells, CRLF, BOM and blank lines', () => {
  const rows = [
    ['id', 'name', 'note'],
    ['a', 'plain', ''],
    ['b', 'has, comma', 'say "hi"'],
    ['c', 'line\nbreak', 'crlf\r\ninside'],
    ['d', 'unicode · ü', '  spaced  ']
  ];
  assert.deepEqual(csv.parse(csv.stringify(rows)), rows);
  assert.deepEqual(csv.parse('\uFEFFa,b\r\n1,2\r\n\r\n3,"x,y"\r\n'), [['a', 'b'], ['1', '2'], ['3', 'x,y']]);
  assert.deepEqual(csv.parse(''), []);
  assert.deepEqual(csv.parse('a,b\n1,"unterminated'), [['a', 'b'], ['1', 'unterminated']]);
});

test('csv.parseObjects maps headers, tolerates missing trailing cells and skips blank rows', () => {
  const text = 'id,name,note\n\nwater,Drink water\nwater2,"Water, sparkling","note ""quoted"""\n';
  assert.deepEqual(csv.parseObjects(text), [
    { id: 'water', name: 'Drink water', note: '' },
    { id: 'water2', name: 'Water, sparkling', note: 'note "quoted"' }
  ]);
  assert.deepEqual(csv.parseObjects(''), []);
  assert.deepEqual(csv.parseObjects('id,name\n,\n'), []);
});
