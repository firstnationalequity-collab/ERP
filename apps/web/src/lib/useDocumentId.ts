import { useSearchParams } from 'react-router-dom';

/** Keep a document drawer addressable from another screen by ID. */
export function useDocumentId() {
  const [params, setParams] = useSearchParams();
  return [params.get('id') ?? undefined, (id: string | null | undefined) => setParams((old) => {
    const next = new URLSearchParams(old);
    if (id) next.set('id', id);
    else next.delete('id');
    return next;
  })] as const;
}
