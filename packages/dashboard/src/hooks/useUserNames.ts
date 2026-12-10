import { useEffect, useState } from 'react';
import { getUsers } from '../api';
import { useAuth } from '../AuthContext';

/** Email by user id, for lists that show who a row belongs to. Nothing is requested without `user:read`; the caller falls back to the id. */
export function useUserNames(): Record<string, string> {
  const { can } = useAuth();
  const allowed = can('user:read');
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    getUsers().then(list => { if (live) setNames(Object.fromEntries(list.map(u => [u.id, u.email]))); }).catch(() => {});
    return () => { live = false; };
  }, [allowed]);
  return names;
}
