import { useEffect, useState } from 'react';
import { AutoComplete, Input } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { DocumentLinks, type NumberMatch } from '@albert/shared';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';

export function GlobalDocumentSearch() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(input.trim()), 180);
    return () => clearTimeout(timer);
  }, [input]);
  const results = useQuery({
    queryKey: ['global-documents', user?.id, query],
    enabled: query.length >= 2,
    queryFn: () => api<NumberMatch[]>(`/dashboard/search?q=${encodeURIComponent(query)}`),
  });
  const matches = query === input.trim() ? results.data ?? [] : [];
  return <AutoComplete value={input} onChange={setInput} style={{ width: 'clamp(145px, 32vw, 300px)' }}
    options={matches.map((m) => ({ value: `${m.kind}:${m.id}`, label: `${m.number} · ${m.kind}` }))}
    onSelect={(selected) => {
      const match = matches.find((m) => `${m.kind}:${m.id}` === selected);
      if (match) navigate(`${DocumentLinks[match.kind].path}?id=${match.id}`);
      setInput('');
      setQuery('');
    }}>
    <Input allowClear maxLength={100} prefix={<SearchOutlined />} aria-label="Search document or lot number"
      placeholder="Find a document or lot" />
  </AutoComplete>;
}
