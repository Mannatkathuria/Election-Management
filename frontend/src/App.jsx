import { BrowserRouter, Routes, Route } from 'react-router-dom';
import './App.css';

import Dashboard from './pages/Dashboard';
import Verify from './pages/Verify';
import Login from './pages/Login';
import ElectoralRoll from './pages/ElectoralRoll';

function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/login" element={<Login />} />
        <Route path="/verify" element={<Verify />} />
        <Route path="/electoral-roll" element={<ElectoralRoll />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;