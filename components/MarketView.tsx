"use client";

import React, { useState, useEffect, useMemo } from 'react';
import { UserAccount, Player, PachangaMatch } from '../types';
import { egolDb, isMarketOrLineupLocked } from '../lib/db';
import { calculateMatchScores } from '../lib/scoring';
import { formatCurrency, formatPercent } from '../lib/utils';
import { Search, Star, TrendingUp, TrendingDown, Lock, SlidersHorizontal, X } from 'lucide-react';

type MarketFilter = 'all' | 'free' | 'affordable' | 'owned' | 'regular' | 'guest';
type MarketSort = 'name' | 'price_desc' | 'price_asc' | 'change_desc' | 'rating_desc' | 'goals_desc' | 'matches_desc';

export default function MarketView({
  user,
  players,
  onUpdateUser
}: {
  user: UserAccount | null;
  players: Player[];
  onUpdateUser: () => void;
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterType, setFilterType] = useState<MarketFilter>('all');
  const [sortBy, setSortBy] = useState<MarketSort>('name');
  const [toastMessage, setToastMessage] = useState<string>('');
  const [matches, setMatches] = useState<PachangaMatch[]>([]);
  const [hasPlayedMatches, setHasPlayedMatches] = useState(false);
  const [lockStatus, setLockStatus] = useState<{ isLocked: boolean; reason?: string }>({ isLocked: false });

  useEffect(() => {
    const fetchMatches = async () => {
      try {
        const mList = await egolDb.getMatches();
        setMatches(mList);
        setHasPlayedMatches(mList.some(m => m.status === 'voting' || m.status === 'scored' || m.status === 'published'));
        setLockStatus(isMarketOrLineupLocked(mList));
      } catch (e) {
        console.error('Error fetching matches:', e);
      }
    };
    fetchMatches();
  }, []);

  const playerPointsMap = useMemo(() => {
    const totals: Record<string, { totalPoints: number; matchesCount: number; avgPoints: number }> = {};
    const finishedMatches = matches.filter(m => m.status === 'scored' || m.status === 'published');

    for (const m of finishedMatches) {
      const teamA = m.teamA || [];
      const teamB = m.teamB || [];
      const stats = m.playerStats || {};
      const statsInput: Record<string, any> = {};
      const directNormalizedVotes: Record<string, Record<string, number>> = {};
      const hasRawVotes = m.rawVotes && Object.keys(m.rawVotes).length > 0;
      const allIds = Array.from(new Set([...teamA, ...teamB, ...Object.keys(stats)]));

      for (const pId of allIds) {
        const st = stats[pId] || { goals: 0, assists: 0, ownGoals: 0, saves: 0 };
        statsInput[pId] = {
          playerId: pId,
          team: teamA.includes(pId) ? 'A' : 'B',
          goals: st.goals || 0,
          assists: st.assists || 0,
          ownGoals: st.ownGoals || 0,
          saves: st.saves || 0,
        };
      }

      if (!hasRawVotes) {
        const hasStoredRatings = Object.values(stats).some((st: any) => st?.rating !== undefined && Number(st.rating) > 0);
        if (hasStoredRatings && teamA.length >= 2 && teamB.length >= 2) {
          const virtualVoters = [teamA[0], teamA[1], teamB[0], teamB[1]];
          virtualVoters.forEach(vId => {
            directNormalizedVotes[vId] = {};
            allIds.forEach(tId => {
              if (tId !== vId) {
                const r = Number(stats[tId]?.rating ?? 5);
                directNormalizedVotes[vId][tId] = Math.max(0, Math.min(1, r / 10));
              }
            });
          });
        }
      }

      const scores = calculateMatchScores({
        scoreA: m.scoreA ?? 0,
        scoreB: m.scoreB ?? 0,
        stats: statsInput,
        votesByVoter: hasRawVotes ? m.rawVotes : undefined,
        directNormalizedVotes: !hasRawVotes && Object.keys(directNormalizedVotes).length > 0 ? directNormalizedVotes : undefined,
      });

      for (const [pId, sc] of Object.entries(scores)) {
        if (!totals[pId]) {
          totals[pId] = { totalPoints: 0, matchesCount: 0, avgPoints: 0 };
        }
        totals[pId].totalPoints += sc.totalPoints;
        totals[pId].matchesCount += 1;
        totals[pId].avgPoints = Math.round((totals[pId].totalPoints / totals[pId].matchesCount) * 10) / 10;
      }
    }

    return totals;
  }, [matches]);

  const filteredPlayers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const ownedSet = new Set(user?.ownedPlayerIds || []);
    const budget = user?.budget ?? 0;

    const filtered = players.filter(p => {
      if (q && !p.name.toLowerCase().includes(q)) return false;

      if (filterType === 'free') return !ownedSet.has(p.id);
      if (filterType === 'affordable') return !ownedSet.has(p.id) && p.currentPrice <= budget;
      if (filterType === 'owned') return ownedSet.has(p.id);
      if (filterType === 'regular') return !p.isGuest;
      if (filterType === 'guest') return !!p.isGuest;
      return true;
    });

    return [...filtered].sort((a, b) => {
      switch (sortBy) {
        case 'price_desc':
          return b.currentPrice - a.currentPrice || a.name.localeCompare(b.name);
        case 'price_asc':
          return a.currentPrice - b.currentPrice || a.name.localeCompare(b.name);
        case 'change_desc':
          return b.priceChangePct - a.priceChangePct || b.currentPrice - a.currentPrice;
        case 'rating_desc':
          return (playerPointsMap[b.id]?.totalPoints ?? b.averageRating) - (playerPointsMap[a.id]?.totalPoints ?? a.averageRating) || b.currentPrice - a.currentPrice;
        case 'goals_desc':
          return (b.stats?.goals || 0) - (a.stats?.goals || 0) || b.currentPrice - a.currentPrice;
        case 'matches_desc':
          return (b.stats?.matchesPlayed || 0) - (a.stats?.matchesPlayed || 0) || a.name.localeCompare(b.name);
        case 'name':
        default:
          return a.name.localeCompare(b.name);
      }
    });
  }, [players, searchQuery, filterType, sortBy, user, playerPointsMap]);

  const hasActiveFilters = searchQuery.trim() !== '' || filterType !== 'all' || sortBy !== 'name';

  const handleBuy = async (playerId: string) => {
    if (!user) return;
    try {
      const res = await egolDb.buyPlayer(user.id, playerId);
      if (res.success) {
        setToastMessage(res.message);
        setTimeout(() => setToastMessage(''), 3000);
        onUpdateUser();
      } else {
        alert(res.message);
      }
    } catch (e) {
      console.error(e);
      alert('Error al realizar la compra.');
    }
  };

  const handleSell = async (playerId: string) => {
    if (!user) return;
    const player = players.find(p => p.id === playerId);
    if (!player) return;
    if (!confirm(`¿Vender a ${player.name} por ${formatCurrency(player.currentPrice)}?`)) return;

    try {
      const res = await egolDb.sellPlayer(user.id, playerId);
      if (res.success) {
        setToastMessage(res.message);
        setTimeout(() => setToastMessage(''), 3000);
        onUpdateUser();
      } else {
        alert(res.message);
      }
    } catch (e) {
      console.error(e);
      alert('Error al realizar la venta.');
    }
  };

  return (
    <div className="space-y-4 text-white">
      {/* Cabecera */}
      <div className="border-b border-neutral-800 pb-3 sm:pb-4 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 sm:gap-3">
        <div>
          <h2 className="text-lg sm:text-xl font-black text-white">Mercado de Fichajes</h2>
          <p className="text-xs text-neutral-500 mt-0.5">Compra y venta de jugadores 24/7</p>
        </div>

        {user && (
          <div className="flex items-center gap-3 sm:gap-4 text-xs sm:text-sm">
            <span className="text-neutral-400">Presupuesto: <span className="font-black text-white">{formatCurrency(user.budget)}</span></span>
            <span className="text-neutral-400">Plantilla: <span className="font-black text-amber-400">{user.ownedPlayerIds.length} / 6</span></span>
          </div>
        )}
      </div>

      {lockStatus.isLocked && (
        <div className="p-3.5 bg-amber-950/40 border border-amber-500/40 text-amber-300 rounded-xl text-xs font-bold flex items-center gap-2.5">
          <Lock className="h-4 w-4 text-amber-400 flex-shrink-0" />
          <span>{lockStatus.reason || 'El mercado está bloqueado temporalmente debido a un partido en juego o votaciones en curso.'}</span>
        </div>
      )}

      {toastMessage && (
        <div className="p-3 bg-neutral-800 border border-neutral-700 text-neutral-200 rounded-xl text-xs font-bold text-center">
          {toastMessage}
        </div>
      )}

      {/* Buscador y Filtros */}
      <div className="bg-neutral-900/70 border border-neutral-800 rounded-xl p-3 space-y-2.5">
        <div className="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center justify-between">
          <div className="relative w-full sm:w-72">
            <input
              type="text"
              placeholder="Buscar jugador..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-neutral-950 border border-neutral-800 text-white text-xs p-2.5 pl-9 rounded-xl focus:outline-none focus:border-amber-400"
            />
            <Search className="h-4 w-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-xs text-neutral-400">
              <SlidersHorizontal className="h-3.5 w-3.5 text-amber-400" />
              <span className="font-bold hidden xs:inline">Orden:</span>
            </div>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as MarketSort)}
              className="bg-neutral-950 border border-neutral-800 text-white text-xs px-2.5 py-2 rounded-xl focus:outline-none focus:border-amber-400"
            >
              <option value="name">Nombre (A-Z)</option>
              <option value="price_desc">Precio: Mayor a menor</option>
              <option value="price_asc">Precio: Menor a mayor</option>
              <option value="change_desc">Mayor subida (%)</option>
              <option value="rating_desc">Más puntos</option>
              <option value="goals_desc">Más goles</option>
              <option value="matches_desc">Más partidos jugados</option>
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setFilterType('all');
                  setSortBy('name');
                }}
                className="inline-flex items-center gap-1 px-2.5 py-2 bg-neutral-800 hover:bg-neutral-700 text-neutral-300 rounded-xl text-xs font-bold transition"
              >
                <X className="h-3.5 w-3.5" />
                Limpiar
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { id: 'all', label: 'Todos' },
              { id: 'free', label: 'Libres' },
              ...(user ? [
                { id: 'affordable', label: 'Fichables' },
                { id: 'owned', label: 'Mi plantilla' }
              ] : []),
              { id: 'regular', label: 'Habituales' },
              { id: 'guest', label: 'Invitados' }
            ].map(chip => (
              <button
                key={chip.id}
                type="button"
                onClick={() => setFilterType(chip.id as MarketFilter)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${
                  filterType === chip.id
                    ? 'bg-amber-400 text-neutral-950'
                    : 'bg-neutral-950 border border-neutral-800 text-neutral-400 hover:text-white'
                }`}
              >
                {chip.label}
              </button>
            ))}
          </div>
          <span className="text-[11px] text-neutral-500 font-semibold">
            {filteredPlayers.length} de {players.length} jugadores
          </span>
        </div>
      </div>

      {/* Lista de Jugadores */}
      <div className="bg-neutral-900 border border-neutral-800 rounded-xl overflow-hidden shadow-sm">
        {filteredPlayers.length === 0 ? (
          <p className="p-6 text-center text-xs text-neutral-500">No se encontraron jugadores.</p>
        ) : (
          <div className="divide-y divide-neutral-800">
            {filteredPlayers.map(player => {
              const isOwned = user ? user.ownedPlayerIds.includes(player.id) : false;
              const isStarter = user ? user.starterPlayerIds.includes(player.id) : false;
              const canAfford = user ? user.budget >= player.currentPrice : false;
              const isTeamFull = user ? user.ownedPlayerIds.length >= 6 : false;
              const hasIncreased = player.priceChangePct > 0;
              const hasDecreased = player.priceChangePct < 0;

              return (
                <div
                  key={player.id}
                  className={`flex items-center justify-between gap-3 px-3 sm:px-4 py-2.5 sm:py-3 ${isOwned ? 'bg-amber-500/5' : 'hover:bg-neutral-800/40'} transition-colors`}
                >
                  {/* Nombre y datos del jugador */}
                  <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
                    <div className="w-8 h-8 rounded-full overflow-hidden bg-neutral-800 border border-neutral-700 flex-shrink-0">
                      <img src={player.avatarUrl || '/logo.png'} alt={player.name} className="w-full h-full object-cover" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-bold text-xs sm:text-sm text-white truncate max-w-[130px] xs:max-w-none">
                          {player.name}
                        </span>
                        {player.isGuest && <span className="text-neutral-500 font-normal text-[10px] sm:text-[11px]">(invitado)</span>}
                        {isOwned && (
                          <span className="text-[9px] font-black text-amber-400 uppercase bg-amber-400/10 px-1 py-0.2 rounded">
                            {isStarter ? 'Titular' : 'Plantilla'}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] sm:text-xs text-neutral-500 mt-0.5">
                        <span>PJ: {player.stats.matchesPlayed}</span>
                        <span>G: {player.stats.goals}</span>
                        <span>A: {player.stats.assists}</span>
                        {hasPlayedMatches && (playerPointsMap[player.id]?.matchesCount > 0 || player.ratingsCount > 0) && (
                          <span className="flex items-center gap-0.5 text-amber-400 font-bold">
                            <Star className="h-3 w-3 fill-amber-400" />
                            {playerPointsMap[player.id]
                              ? `${playerPointsMap[player.id].totalPoints} pts`
                              : `${player.averageRating} pts`}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Bloque Precio y Variación (Ancho fijo para alineación exacta) */}
                  <div className="flex items-center gap-2.5 sm:gap-3 flex-shrink-0">
                    <div className="w-16 sm:w-20 text-right">
                      <span className="font-black text-amber-400 text-xs sm:text-sm block whitespace-nowrap">
                        {formatCurrency(player.currentPrice)}
                      </span>
                      {hasIncreased ? (
                        <span className="inline-flex items-center justify-end gap-0.5 text-emerald-400 text-[10px] font-bold">
                          <TrendingUp className="h-3 w-3" />{formatPercent(player.priceChangePct)}
                        </span>
                      ) : hasDecreased ? (
                        <span className="inline-flex items-center justify-end gap-0.5 text-red-400 text-[10px] font-bold">
                          <TrendingDown className="h-3 w-3" />{formatPercent(player.priceChangePct)}
                        </span>
                      ) : (
                        <span className="text-neutral-500 text-[10px] font-bold block">
                          0 %
                        </span>
                      )}
                    </div>

                    {/* Bloque Botón (Ancho fijo para alineación exacta en toda la lista) */}
                    <div className="w-20 sm:w-24 flex justify-end">
                      {isOwned ? (
                        <button
                          onClick={() => handleSell(player.id)}
                          disabled={lockStatus.isLocked}
                          className={`w-full py-1.5 font-bold rounded-lg text-xs transition text-center ${
                            lockStatus.isLocked
                              ? 'bg-neutral-800/50 text-neutral-600 cursor-not-allowed'
                              : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                          }`}
                        >
                          Vender
                        </button>
                      ) : (
                        <button
                          onClick={() => handleBuy(player.id)}
                          disabled={!user || isTeamFull || !canAfford || lockStatus.isLocked}
                          className={`w-full py-1.5 font-black rounded-lg text-xs transition text-center ${
                            !user || isTeamFull || !canAfford || lockStatus.isLocked
                              ? 'bg-neutral-800 text-neutral-500 cursor-not-allowed'
                              : 'bg-amber-500 hover:bg-amber-400 text-neutral-950 shadow-sm'
                          }`}
                        >
                          {lockStatus.isLocked
                            ? 'Bloqueado'
                            : isTeamFull
                            ? 'Llena'
                            : !canAfford
                            ? 'Sin saldo'
                            : 'Fichar'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
