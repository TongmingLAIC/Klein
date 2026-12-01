import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { assign } from './api';
export default function Page() {
  const [userId, setUserId] = useState('');
  const params = useParams();
  async function submit(event) {
    event.preventDefault();
    const result = await assign(params.id, userId);
    console.log(result.assignment_id);
  }
  return <form onSubmit={submit}>
    <input name="userId" required value={userId} onChange={e => setUserId(e.target.value)} />
    <button type="submit">Assign asset</button>
  </form>;
}
