import { Badge } from '../ui';
import type { ConnectionStatus } from '../../../core/client/types.js';
import { statusOf } from '../lib/show';

export const StatusBadge = ({ status }: { readonly status: ConnectionStatus }) => { const s = statusOf(status); return <Badge tone={s.tone}>{s.word}</Badge>; };
