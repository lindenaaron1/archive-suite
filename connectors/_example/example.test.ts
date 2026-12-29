import { expect } from 'vitest';
import { describeConnector } from '../../core/testkit.js';
import connector from './index.js';
import { MadeUpService } from './service.js';

describeConnector(import.meta.dirname, {
  connector,
  fields: { address: 'https://messages.example.com', key: 'made-up-key-1234' },
  world: () => new MadeUpService(),
  items: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'],
  addNew: (w) => w.add().id,
  edit: (w) => (w.edit('m2', 'The umbrella is not needed.'), 'm2'),
  remove: (w) => (w.delete('m5'), 'm5'),
  attachment: { item: 'm4', name: 'lighthouse.txt', data: 'A drawing of a lighthouse, 3 windows.\n' },
  // The made-up service gives three messages a page, whatever is asked: that is its real size.
  real: () => ({ world: new MadeUpService('made-up-key-1234', 60), items: 60 }),
  webhook: (w, { now, key }) => ({ request: w.hook(key, now, [w.messages[0], w.messages[1]]), items: ['m1', 'm2'] }),
  look: (items) => {
    expect(items.get('m1')).toMatchObject({ account: 'sample', sender: { name: 'Pat Sample' }, direction: 'out', title: 'Lunch', text: 'The lunch order is ready.' });
    expect(items.get('m2')).toMatchObject({ direction: 'in', conversation: { id: 'Garden' } });
  },
});
