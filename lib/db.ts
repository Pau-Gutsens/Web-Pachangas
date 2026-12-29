import { UserAccount, Player, PachangaMatch, UserRole, CorrectionRequest, LineupSnapshot, MatchEvent, BudgetTransaction, BudgetTransactionType, UserNotification, SeasonChampion } from '../types';
import { calculateMatchScores, calculateManagerPoints } from './scoring';
import { supabase } from './supabase';
import { TITULARES, MAX_PLANTILLA } from './config';

const PREFIX = 'egol_fantasy_';

export function autoFillStarters(ownedIds: string[], starterIds: string[]): string[] {
  let validStarters = (starterIds || []).filter(id => (ownedIds || []).includes(id));
  const benchPlayers = (ownedIds || []).filter(id => !validStarters.includes(id));
  while (validStarters.length < TITULARES && benchPlayers.length > 0) {
    validStarters.push(benchPlayers.shift()!);
  }
  return validStarters;
}

export function computeStatsAndScoreFromEvents(
  events: MatchEvent[],
  allPlayerIds: string[]
): {
  scoreA: number;
  scoreB: number;
  stats: Record<string, { goals: number; assists: number; ownGoals: number; saves: number }>;
} {
  let scoreA = 0;
  let scoreB = 0;
  const stats: Record<string, { goals: number; assists: number; ownGoals: number; saves: number }> = {};

  for (const id of allPlayerIds) {
    stats[id] = { goals: 0, assists: 0, ownGoals: 0, saves: 0 };
  }

  for (const ev of events) {
    if (!stats[ev.playerId]) {
      stats[ev.playerId] = { goals: 0, assists: 0, ownGoals: 0, saves: 0 };
    }
    if (ev.assistantId && !stats[ev.assistantId]) {
      stats[ev.assistantId] = { goals: 0, assists: 0, ownGoals: 0, saves: 0 };
    }

    if (ev.type === 'goal') {
      if (ev.team === 'A') scoreA++;
      else scoreB++;
      stats[ev.playerId].goals++;
      if (ev.assistantId) {
        stats[ev.assistantId].assists++;
      }
    } else if (ev.type === 'own_goal') {
      if (ev.team === 'A') scoreB++;
      else scoreA++;
      stats[ev.playerId].ownGoals++;
    } else if (ev.type === 'save') {
      stats[ev.playerId].saves = Math.min(3, (stats[ev.playerId].saves || 0) + 1);
    }
  }

  return { scoreA, scoreB, stats };
}

export function isMarketOrLineupLocked(matches: PachangaMatch[]): { isLocked: boolean; reason?: string } {
  // Los partidos cancelados o de prueba (isOfficial === false) nunca bloquean el mercado ni las alineaciones
  const validMatches = matches.filter(m => m.status !== ('cancelled' as any) && m.isOfficial !== false);
  const active = validMatches.find(m => m.status === 'live' || m.status === 'closed' || m.status === 'voting' || m.status === 'locked');
  if (active) {
    return {
      isLocked: true,
      reason: active.status === 'voting'
        ? 'Mercado y alineaciones bloqueados por votaciones en curso (hasta la publicación de resultados).'
        : active.status === 'closed'
        ? 'Mercado y alineaciones bloqueados: partido finalizado pendiente de verificación del acta.'
        : 'Mercado y alineaciones bloqueados: partido en juego.'
    };
  }

  // Mientras el partido esté en 'upcoming', mercado y alineaciones permanecen abiertos hasta que el admin le dé a comenzar partido
  return { isLocked: false };
}


function getStorage<T>(key: string, defaultValue: T): T {
  if (typeof window === 'undefined') return defaultValue;
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? JSON.parse(raw) : defaultValue;
  } catch {
    return defaultValue;
  }
}

function setStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (e) {
    console.warn('Storage error:', e);
  }
}

function mapProfileToUser(data: any): UserAccount {
  const cleanUser = (data.name || '').trim().toLowerCase();
  const isPagusa = cleanUser === 'pagusa';
  const role: UserRole = (data.role === 'admin' || isPagusa) ? 'admin' : (data.role || 'member');
  
  // Presupuesto en K€ (100.000 K€ = 100 M€)
  const rawBudget = data.budget !== undefined && data.budget !== null ? Number(data.budget) : 100000;
  const owned = Array.isArray(data.owned_player_ids) ? data.owned_player_ids : (Array.isArray(data.ownedPlayerIds) ? data.ownedPlayerIds : []);
  const rawStarters = Array.isArray(data.starter_player_ids) ? data.starter_player_ids : (Array.isArray(data.starterPlayerIds) ? data.starterPlayerIds : []);
  const starterPlayerIds = autoFillStarters(owned, rawStarters);

  // Presupuesto en K€: usar directamente el valor de DB.
  // El único caso a corregir es el valor legacy 100 (antiguo default en M€) en usuarios sin compras.
  let budget = rawBudget;
  if (rawBudget === 100 && owned.length === 0) {
    // Valor antiguo por defecto de 100 M€ → convertir a 100 000 K€
    budget = 100000;
    if (data.id) {
      try { supabase.from('profiles').update({ budget }).eq('id', data.id).then(); } catch {}
    }
  }

  // Por especificación sección 2: Pagusa es la administradora y está vinculada a Gutsens
  const defaultLinkedId = isPagusa ? 'ce470862-4bac-49d5-becb-2abbe2cff860' : null;
  const linkedPlayerId = data.linked_player_id ?? data.linkedPlayerId ?? defaultLinkedId;
  const linkStatus = data.link_status ?? data.linkStatus ?? (isPagusa ? 'approved' : 'none');

  return {
    id: data.id,
    username: data.name,
    role: role,
    budget,
    ownedPlayerIds: owned,
    starterPlayerIds,
    captainId: data.captain_id ?? data.captainId ?? null,
    linkedPlayerId,
    linkStatus,
    totalPoints: Number(data.total_points ?? data.totalPoints ?? 0),
    lastMatchPoints: Number(data.last_match_points ?? data.lastMatchPoints ?? 0),
  };
}

export function normalizeMatchStatus(s?: string): PachangaMatch['status'] {
  if (!s) return 'upcoming';
  if (s === 'cancelled') return 'cancelled';
  if (s === 'open' || s === 'draft' || s === 'created') return 'upcoming';
  if (s === 'locked') return 'live';
  if (s === 'closed') return 'closed';
  if (s === 'published') return 'published';
  if (s === 'live' || s === 'closed' || s === 'voting' || s === 'scored' || s === 'published') {
    return s as PachangaMatch['status'];
  }
  return 'upcoming';
}

export const egolDb = {
  getCurrentUser(): UserAccount | null {
    const user = getStorage<UserAccount | null>('session_user', null);
    if (user && user.username.toLowerCase() === 'pau') {
      if (typeof window !== 'undefined') {
        localStorage.removeItem(PREFIX + 'session_user');
      }
      return null;
    }
    return user;
  },

  async syncCurrentUser(): Promise<UserAccount | null> {
    const cached = this.getCurrentUser();
    if (!cached || !cached.id) return cached;

    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', cached.id)
        .maybeSingle();

      if (!error && data) {
        const freshUser = mapProfileToUser(data);
        setStorage('session_user', freshUser);
        return freshUser;
      }
    } catch (e) {
      console.warn('Error syncing current user:', e);
    }
    return cached;
  },

  async getUsers(): Promise<Record<string, { password: string; account: UserAccount }>> {
    const { data, error } = await supabase
      .from('profiles')
      .select('*');

    if (error) {
      console.error('Error fetching profiles:', error);
      return {};
    }

    const users: Record<string, { password: string; account: UserAccount }> = {};
    data?.forEach((profile: any) => {
      users[profile.name.toLowerCase()] = {
        password: '',
        account: mapProfileToUser(profile)
      };
    });
    return users;
  },

  async login(username: string, password: string): Promise<{ success: boolean; user?: UserAccount; message?: string }> {
    const cleanUser = username.trim().toLowerCase();

    // En este modelo simplificado, buscamos el perfil en Supabase
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .ilike('name', username.trim())
      .maybeSingle();

    if (error || !data) {
      return { success: false, message: 'Usuario no encontrado. Asegúrate de registrarte si es tu primera vez.' };
    }

    const user = mapProfileToUser(data);
    setStorage('session_user', user);
    return { success: true, user };
  },

  async signup(username: string, password: string, selectedPlayerId?: string): Promise<{ success: boolean; user?: UserAccount; message?: string }> {
    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !password) {
      return { success: false, message: 'Rellena usuario y contraseña.' };
    }

    // Comprobar si ya existe un perfil con ese nombre en Supabase
    const { data: existing } = await supabase
      .from('profiles')
      .select('*')
      .ilike('name', username.trim())
      .maybeSingle();

    if (existing) {
      const user = mapProfileToUser(existing);
      setStorage('session_user', user);
      return { success: true, user };
    }

    // El check constraint en PostgreSQL profiles_role_check requiere 'admin' o 'member'
    const role = cleanUser === 'pagusa' ? 'admin' : 'member';
    const generatedId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : undefined;

    // Admin Pagusa vinculado a Gutsens automáticamente
    let linkedPlayerId: string | null = selectedPlayerId || null;
    let linkStatus: 'approved' | 'pending' | 'none' = selectedPlayerId ? 'pending' : 'none';

    if (role === 'admin') {
      try {
        const { data: gutsens } = await supabase.from('players').select('id').ilike('name', 'Gutsens').maybeSingle();
        if (gutsens) {
          linkedPlayerId = gutsens.id;
          linkStatus = 'approved';
        }
      } catch (e) {
        console.warn('Could not find player Gutsens for Pagusa:', e);
      }
    }

    let data: any = null;
    const fullPayload: any = {
      name: username.trim(),
      role: role,
      alias: username.trim(),
      budget: 100000, // 100 M€ en K€
      owned_player_ids: [],
      starter_player_ids: [],
      linked_player_id: linkedPlayerId,
      link_status: linkStatus,
      total_points: 0,
      last_match_points: 0,
    };
    if (generatedId) fullPayload.id = generatedId;

    const fullInsert = await supabase
      .from('profiles')
      .insert(fullPayload)
      .select()
      .maybeSingle();

    if (!fullInsert.error && fullInsert.data) {
      data = fullInsert.data;
    } else {
      console.warn('Full profiles insert failed, trying basic insert:', fullInsert.error);
      const basicPayload: any = {
        name: username.trim(),
        role: role,
        alias: username.trim()
      };
      if (generatedId) basicPayload.id = generatedId;

      const fallback = await supabase
        .from('profiles')
        .insert(basicPayload)
        .select()
        .maybeSingle();

      if (fallback.error) {
        console.error('Supabase registration error:', fallback.error);
        return {
          success: false,
          message: `Error al registrar en Supabase: ${fallback.error.message}. Por favor ejecuta el script SQL en Supabase para deshabilitar RLS y añadir columnas.`
        };
      }
      data = fallback.data;
    }

    if (!data) {
      return { success: false, message: 'No se pudo crear el perfil en la base de datos.' };
    }

    const newAccount = mapProfileToUser(data);
    setStorage('session_user', newAccount);
    return { success: true, user: newAccount };
  },

  async updateAccountLink(userId: string, playerId: string | null, linkStatus: 'approved' | 'pending' | 'none'): Promise<{ success: boolean; message: string }> {
    try {
      const { error } = await supabase
        .from('profiles')
        .update({
          linked_player_id: playerId,
          link_status: linkStatus
        })
        .eq('id', userId);

      if (error) throw error;
      await this.syncCurrentUser();
      return { success: true, message: 'Vínculo actualizado con éxito.' };
    } catch (e: any) {
      console.error('Error updating account link:', e);
      return { success: false, message: e.message || 'Error al actualizar vínculo.' };
    }
  },

  async reopenMatch(matchId: string): Promise<{ success: boolean; message: string }> {
    try {
      const { error } = await supabase
        .from('pachangas')
        .update({ status: 'voting' })
        .eq('id', matchId);

      if (error) throw error;
      return { success: true, message: 'Partido reabierto para corrección de acta.' };
    } catch (e: any) {
      console.error('Error reopening match:', e);
      return { success: false, message: e.message || 'Error al reabrir partido.' };
    }
  },

  async cancelMatch(matchId: string): Promise<{ success: boolean; message: string }> {
    try {
      // 1. Eliminar el partido cancelado de Supabase para que no quede huérfano ni en admin ni en historial
      let { error } = await supabase
        .from('pachangas')
        .delete()
        .eq('id', matchId);

      // Si no se puede borrar (ej: permisos o FK), marcar como 'cancelled'
      if (error) {
        const updateRes = await supabase
          .from('pachangas')
          .update({ status: 'cancelled' })
          .eq('id', matchId);
        if (!updateRes.error) {
          error = null;
        }
      }

      if (error) throw error;
      return { success: true, message: 'Partido cancelado correctamente. El mercado y las alineaciones se han desbloqueado.' };
    } catch (e: any) {
      console.error('Error cancelling match:', e);
      return { success: false, message: e.message || 'Error al cancelar el partido.' };
    }
  },

  async resetPassword(username: string, newPassword: string): Promise<{ success: boolean; message: string }> {
    // Nota: En una app real con Supabase Auth, esto sería un flujo de recuperación de email
    return { success: false, message: 'Recuperación de contraseña no disponible en este modo.' };
  },

  logout(): void {
    if (typeof window !== 'undefined') {
      localStorage.removeItem(PREFIX + 'session_user');
    }
  },

  async getPlayers(): Promise<Player[]> {
    const { data, error } = await supabase
      .from('players')
      .select('*')
      .order('name', { ascending: true });

    if (error) {
      console.error('Error fetching players:', error);
      return [];
    }

    return (data || []).map((p: any) => ({
      id: p.id,
      name: p.name,
      isGuest: p.is_guest ?? p.isGuest ?? false,
      avatarUrl: p.avatar_url ?? p.avatarUrl ?? `https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=250&q=80`,
      currentPrice: Number(p.current_price ?? p.currentPrice ?? 20000),
      previousPrice: Number(p.previous_price ?? p.previousPrice ?? 20000),
      priceChangePct: Number(p.price_change_pct ?? p.priceChangePct ?? 0),
      averageRating: Number(p.average_rating ?? p.averageRating ?? 0),
      ratingsCount: Number(p.ratings_count ?? p.ratingsCount ?? 0),
      stats: p.stats ?? { goals: 0, assists: 0, ownGoals: 0, saves: 0, matchesPlayed: 0 }
    }));
  },

  async savePlayer(player: Player): Promise<void> {
    const { error } = await supabase
      .from('players')
      .upsert({
        id: player.id,
        name: player.name,
        is_guest: player.isGuest,
        avatar_url: player.avatarUrl,
        current_price: player.currentPrice,
        previous_price: player.previousPrice,
        price_change_pct: player.priceChangePct,
        average_rating: player.averageRating,
        ratings_count: player.ratingsCount,
        stats: player.stats
      });
    if (error) console.error('Error saving player:', error);
  },

  async addPlayer(name: string, isGuest: boolean, avatarUrl?: string): Promise<Player> {
    const cleanName = name.trim();
    if (!cleanName) {
      throw new Error('El nombre del jugador no puede estar vacío.');
    }

    if (isGuest) {
      const existingPlayers = await this.getPlayers();
      const duplicateGuest = existingPlayers.find(
        p => p.isGuest && p.name.trim().toLowerCase() === cleanName.toLowerCase()
      );
      if (duplicateGuest) {
        throw new Error(`Ya existe un invitado con el nombre "${duplicateGuest.name}".`);
      }
    }

    const defaultAvatar = isGuest
      ? `https://images.unsplash.com/photo-1570295999919-56ceb5ecca61?auto=format&fit=crop&w=250&q=80`
      : `https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=250&q=80`;

    const { data, error } = await supabase
      .from('players')
      .insert({
        name: cleanName,
        is_guest: isGuest,
        avatar_url: avatarUrl || defaultAvatar,
        current_price: 20000,
        previous_price: 20000,
        price_change_pct: 0,
        average_rating: 0,
        ratings_count: 0,
        stats: { goals: 0, assists: 0, ownGoals: 0, saves: 0, matchesPlayed: 0 }
      })
      .select()
      .single();

    if (error) throw error;
    return {
      id: data.id,
      name: data.name,
      isGuest: data.is_guest ?? isGuest,
      avatarUrl: data.avatar_url,
      currentPrice: Number(data.current_price ?? 20000),
      previousPrice: Number(data.previous_price ?? 20000),
      priceChangePct: Number(data.price_change_pct ?? 0),
      averageRating: Number(data.average_rating ?? 0),
      ratingsCount: Number(data.ratings_count ?? 0),
      stats: data.stats || { goals: 0, assists: 0, ownGoals: 0, saves: 0, matchesPlayed: 0 }
    };
  },

  async buyPlayer(userId: string, playerId: string): Promise<{ success: boolean; message: string; user?: UserAccount }> {
    const currentUser = this.getCurrentUser();
    if (!currentUser) return { success: false, message: 'Inicia sesión.' };

    const matches = await this.getMatches();
    const lock = isMarketOrLineupLocked(matches);
    if (lock.isLocked) {
      return { success: false, message: lock.reason || 'El mercado está bloqueado durante la jornada.' };
    }

    const { data: player } = await supabase
      .from('players')
      .select('*')
      .eq('id', playerId)
      .single();

    if (!player) return { success: false, message: 'Jugador no encontrado.' };

    const rawPrice = Number(player.current_price ?? player.currentPrice ?? 20000);
    // Convertir M€ → K€ si el precio parece estar en M€ (<=1000)
    const price = rawPrice <= 1000 ? rawPrice * 1000 : rawPrice;

    if (currentUser.ownedPlayerIds.includes(playerId)) {
      return { success: false, message: 'Ya tienes a este jugador en tu plantilla.' };
    }

    if (currentUser.ownedPlayerIds.length >= MAX_PLANTILLA) {
      return { success: false, message: 'Límite alcanzado.' };
    }

    if (currentUser.budget < price) {
      return { success: false, message: 'Presupuesto insuficiente.' };
    }

    // Todas las compras se pagan al precio real del jugador (sec. 7)
    const prevBudget = currentUser.budget;
    const newBudget = Math.round((currentUser.budget - price) * 10) / 10;
    currentUser.budget = newBudget;
    currentUser.ownedPlayerIds.push(playerId);

    // Si hay hueco libre de titular, se coloca de titular automáticamente
    currentUser.starterPlayerIds = autoFillStarters(currentUser.ownedPlayerIds, currentUser.starterPlayerIds);

    setStorage('session_user', currentUser);

    try {
      await supabase
        .from('profiles')
        .update({
          budget: currentUser.budget,
          owned_player_ids: currentUser.ownedPlayerIds,
          starter_player_ids: currentUser.starterPlayerIds,
        })
        .eq('id', currentUser.id);
    } catch (e) {
      console.warn('Could not sync profile to Supabase on buyPlayer:', e);
    }

    // Registrar auditoría de transacción
    await this.recordBudgetTransaction({
      userId: currentUser.id,
      username: currentUser.username,
      type: 'buy',
      description: `Compra de ${player.name}`,
      playerName: player.name,
      amount: -price,
      previousBudget: prevBudget,
      newBudget: newBudget
    });

    return { success: true, message: `¡Has fichado a ${player.name}!`, user: currentUser };

  },

  async sellPlayer(userId: string, playerId: string): Promise<{ success: boolean; message: string; user?: UserAccount }> {
    const currentUser = this.getCurrentUser();
    if (!currentUser) return { success: false, message: 'Inicia sesión.' };

    const matches = await this.getMatches();
    const lock = isMarketOrLineupLocked(matches);
    if (lock.isLocked) {
      return { success: false, message: lock.reason || 'El mercado está bloqueado durante la jornada.' };
    }

    const { data: player } = await supabase
      .from('players')
      .select('*')
      .eq('id', playerId)
      .single();

    if (!player) return { success: false, message: 'Jugador no encontrado.' };

    if (!currentUser.ownedPlayerIds.includes(playerId)) {
      return { success: false, message: 'No tienes a este jugador en tu plantilla.' };
    }

    const prevBudget = currentUser.budget;
    const rawPrice = Number(player.current_price ?? player.currentPrice ?? 20000);
    // Convertir M€ → K€ si el precio parece estar en M€ (<=1000)
    const price = rawPrice <= 1000 ? rawPrice * 1000 : rawPrice;
    const newBudget = Math.round((currentUser.budget + price) * 10) / 10;
    currentUser.budget = newBudget;
    currentUser.ownedPlayerIds = currentUser.ownedPlayerIds.filter(id => id !== playerId);
    currentUser.starterPlayerIds = currentUser.starterPlayerIds.filter(id => id !== playerId);

    // Si tienes un jugador en el banquillo y hay hueco libre de titular, se pone automáticamente de titular
    currentUser.starterPlayerIds = autoFillStarters(currentUser.ownedPlayerIds, currentUser.starterPlayerIds);

    if (currentUser.captainId && !currentUser.starterPlayerIds.includes(currentUser.captainId)) {
      currentUser.captainId = null;
    }

    setStorage('session_user', currentUser);

    try {
      await supabase
        .from('profiles')
        .update({
          budget: currentUser.budget,
          owned_player_ids: currentUser.ownedPlayerIds,
          starter_player_ids: currentUser.starterPlayerIds,
          captain_id: currentUser.captainId
        })
        .eq('id', currentUser.id);
    } catch (e) {
      console.warn('Could not sync profile to Supabase on sellPlayer:', e);
    }

    // Registrar auditoría de transacción
    await this.recordBudgetTransaction({
      userId: currentUser.id,
      username: currentUser.username,
      type: 'sell',
      description: `Venta de ${player.name}`,
      playerName: player.name,
      amount: price,
      previousBudget: prevBudget,
      newBudget: newBudget
    });

    return { success: true, message: `Has vendido a ${player.name}.`, user: currentUser };
  },

  async setStarters(starterIds: string[]): Promise<{ success: boolean; message: string; user?: UserAccount }> {
    const currentUser = this.getCurrentUser();
    if (!currentUser) return { success: false, message: 'Inicia sesión.' };

    const matches = await this.getMatches();
    const lock = isMarketOrLineupLocked(matches);
    if (lock.isLocked) {
      return { success: false, message: lock.reason || 'Las alineaciones están bloqueadas durante la jornada.' };
    }

    if (starterIds.length > 5) {
      return { success: false, message: 'Solo puedes tener como máximo 5 jugadores titulares.' };
    }

    // Auto-rellenar si hay hueco libre de titular y hay alguien en el banquillo
    const filledStarters = autoFillStarters(currentUser.ownedPlayerIds, starterIds);
    currentUser.starterPlayerIds = filledStarters;
    // Si el capitán actual ya no está entre los titulares, quitarlo
    if (currentUser.captainId && !filledStarters.includes(currentUser.captainId)) {
      currentUser.captainId = null;
    }
    setStorage('session_user', currentUser);

    try {
      await supabase
        .from('profiles')
        .update({
          starter_player_ids: currentUser.starterPlayerIds,
          captain_id: currentUser.captainId
        })
        .eq('id', currentUser.id);
    } catch (e) {
      console.warn('Could not sync starters to Supabase:', e);
    }

    return { success: true, message: 'Alineación de titulares actualizada.', user: currentUser };
  },

  async setCaptain(captainId: string | null): Promise<{ success: boolean; message: string; user?: UserAccount }> {
    const currentUser = this.getCurrentUser();
    if (!currentUser) return { success: false, message: 'Inicia sesión.' };

    const matches = await this.getMatches();
    const lock = isMarketOrLineupLocked(matches);
    if (lock.isLocked) {
      return { success: false, message: lock.reason || 'Las alineaciones están bloqueadas durante la jornada.' };
    }

    if (captainId && !currentUser.starterPlayerIds.includes(captainId)) {
      return { success: false, message: 'El capitán debe ser uno de los 5 titulares.' };
    }

    currentUser.captainId = captainId;
    setStorage('session_user', currentUser);

    try {
      await supabase
        .from('profiles')
        .update({ captain_id: captainId })
        .eq('id', currentUser.id);
    } catch (e) {
      console.warn('Could not sync captain to Supabase:', e);
    }

    return { success: true, message: 'Capitán actualizado con éxito.', user: currentUser };
  },

  async getMatches(): Promise<PachangaMatch[]> {
    const { data, error } = await supabase
      .from('pachangas')
      .select('*')
      .order('date', { ascending: false });

    if (error) {
      console.error('Error fetching matches:', error);
      return [];
    }

    const mappedMatches: PachangaMatch[] = (data || [])
      .filter((m: any) => normalizeMatchStatus(m.status) !== 'cancelled')
      .map((m: any) => ({
        id: m.id,
        date: m.date ? (typeof m.date === 'string' ? m.date.split('T')[0] : new Date(m.date).toISOString().split('T')[0]) : '',
        startTime: m.start_time || m.startTime || '17:00',
        endTime: m.end_time || m.endTime || '18:30',
        format: m.format || 5,
        status: normalizeMatchStatus(m.status),
        teamA: Array.isArray(m.team_a) ? m.team_a : (Array.isArray(m.teamA) ? m.teamA : []),
        teamB: Array.isArray(m.team_b) ? m.team_b : (Array.isArray(m.teamB) ? m.teamB : []),
        scoreA: m.score_a !== undefined ? m.score_a : m.scoreA,
        scoreB: m.score_b !== undefined ? m.score_b : m.scoreB,
        playerStats: m.player_stats || m.playerStats || {},
        rawVotes: m.raw_votes || m.rawVotes || {},
        lineupSnapshots: m.lineup_snapshots || m.lineupSnapshots || {},
        corrections: m.corrections || [],
        events: Array.isArray(m.events) ? m.events : [],
        isOfficial: m.is_official ?? m.isOfficial ?? true
      }));

    const nowMs = Date.now();
    const expiredUpcomingIds: string[] = [];
    const activeMatches = mappedMatches.filter(m => {
      if (m.status !== 'upcoming' || !m.date) return true;
      const rawTime = (m.endTime || m.startTime || '23:59').trim();
      const [hh = '23', mm = '59'] = rawTime.split(':');
      const matchEnd = new Date(`${m.date}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:00`);
      if (!isNaN(matchEnd.getTime()) && nowMs > matchEnd.getTime()) {
        expiredUpcomingIds.push(m.id);
        return false;
      }
      return true;
    });

    if (expiredUpcomingIds.length > 0) {
      await Promise.allSettled(expiredUpcomingIds.map(id => this.cancelMatch(id)));
    }

    const isAdmin = this.getCurrentUser()?.role === 'admin';
    return isAdmin ? activeMatches : activeMatches.filter(m => m.isOfficial !== false);
  },

  async getMatch(id: string): Promise<PachangaMatch | undefined> {
    const { data, error } = await supabase
      .from('pachangas')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) return undefined;

    return {
      id: data.id,
      date: data.date ? (typeof data.date === 'string' ? data.date.split('T')[0] : new Date(data.date).toISOString().split('T')[0]) : '',
      startTime: data.start_time || data.startTime || '17:00',
      endTime: data.end_time || data.endTime || '18:30',
      format: data.format || 5,
      status: normalizeMatchStatus(data.status),
      teamA: Array.isArray(data.team_a) ? data.team_a : (Array.isArray(data.teamA) ? data.teamA : []),
      teamB: Array.isArray(data.team_b) ? data.team_b : (Array.isArray(data.teamB) ? data.teamB : []),
      scoreA: data.score_a !== undefined ? data.score_a : data.scoreA,
      scoreB: data.score_b !== undefined ? data.score_b : data.scoreB,
      playerStats: data.player_stats || data.playerStats || {},
      rawVotes: data.raw_votes || data.rawVotes || {},
      lineupSnapshots: data.lineup_snapshots || data.lineupSnapshots || {},
      corrections: data.corrections || [],
      events: Array.isArray(data.events) ? data.events : [],
      isOfficial: data.is_official ?? data.isOfficial ?? true
    };
  },

  async createMatch(payload: {
    date: string;
    startTime: string;
    endTime: string;
    format: number;
    teamA?: string[];
    teamB?: string[];
    isOfficial?: boolean;
  }): Promise<PachangaMatch> {
    const teamA = payload.teamA || [];
    const teamB = payload.teamB || [];
    const isOfficial = payload.isOfficial ?? true;
    let { data, error } = await supabase
      .from('pachangas')
      .insert({
        date: payload.date,
        start_time: payload.startTime,
        end_time: payload.endTime,
        status: 'upcoming',
        format: payload.format || 5,
        team_a: teamA,
        team_b: teamB,
        is_official: isOfficial
      })
      .select()
      .single();

    if (error && (error.code === '23514' || error.message?.includes('pachangas_status_check'))) {
      console.warn('pachangas_status_check constraint triggered, retrying with status "open"...');
      const retry = await supabase
        .from('pachangas')
        .insert({
          date: payload.date,
          start_time: payload.startTime,
          end_time: payload.endTime,
          status: 'open',
          format: payload.format || 5,
          team_a: teamA,
          team_b: teamB,
          is_official: isOfficial
        })
        .select()
        .single();

      if (!retry.error && retry.data) {
        data = retry.data;
        error = null;
      } else if (retry.error) {
        const retryDraft = await supabase
          .from('pachangas')
          .insert({
            date: payload.date,
            start_time: payload.startTime,
            end_time: payload.endTime,
            status: 'draft',
            format: payload.format || 5,
            team_a: teamA,
            team_b: teamB
          })
          .select()
          .single();
        if (!retryDraft.error && retryDraft.data) {
          data = retryDraft.data;
          error = null;
        }
      }
    }

    if (error) {
      console.error('Error creating match:', error);
      throw error;
    }

    return {
      id: data.id,
      date: data.date ? (typeof data.date === 'string' ? data.date.split('T')[0] : new Date(data.date).toISOString().split('T')[0]) : payload.date,
      startTime: data.start_time || payload.startTime,
      endTime: data.end_time || payload.endTime,
      format: data.format || payload.format || 5,
      status: normalizeMatchStatus(data.status),
      teamA: [],
      teamB: []
    };
  },

  async updateMatchTeams(matchId: string, teamA: string[], teamB: string[]): Promise<PachangaMatch | undefined> {
    const { data, error } = await supabase
      .from('pachangas')
      .update({ team_a: teamA, team_b: teamB })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error) {
      console.error('Error updating match teams:', error);
      throw error;
    }

    if (!data) return undefined;

    return {
      id: data.id,
      date: data.date ? (typeof data.date === 'string' ? data.date.split('T')[0] : new Date(data.date).toISOString().split('T')[0]) : '',
      startTime: data.start_time || '17:00',
      endTime: data.end_time || '18:30',
      format: data.format || 5,
      status: normalizeMatchStatus(data.status),
      teamA: data.team_a || teamA,
      teamB: data.team_b || teamB,
      scoreA: data.score_a,
      scoreB: data.score_b
    };
  },

  async addPlayerToMatchTeam(matchId: string, playerId: string, team: 'A' | 'B'): Promise<void> {
    const match = await this.getMatch(matchId);
    if (!match) return;
    const teamA = (match.teamA || []).filter(id => id !== playerId);
    const teamB = (match.teamB || []).filter(id => id !== playerId);
    if (team === 'A') teamA.push(playerId);
    if (team === 'B') teamB.push(playerId);
    await this.updateMatchTeams(matchId, teamA, teamB);
  },

  async updateMatchStatus(matchId: string, status: PachangaMatch['status']): Promise<PachangaMatch | undefined> {
    let { data, error } = await supabase
      .from('pachangas')
      .update({ status })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error && (error.code === '23514' || error.message?.includes('pachangas_status_check'))) {
      const fallbackStatus = status === 'upcoming' ? 'open' : status === 'voting' ? 'closed' : status === 'scored' ? 'scored' : 'open';
      const retry = await supabase
        .from('pachangas')
        .update({ status: fallbackStatus })
        .eq('id', matchId)
        .select()
        .maybeSingle();

      if (!retry.error) {
        data = retry.data;
        error = null;
      }
    }

    if (error) {
      console.error('Error updating match status:', error);
      throw error;
    }

    if (!data) return undefined;
    return {
      id: data.id,
      date: data.date ? (typeof data.date === 'string' ? data.date.split('T')[0] : new Date(data.date).toISOString().split('T')[0]) : '',
      startTime: data.start_time || '17:00',
      endTime: data.end_time || '18:30',
      format: data.format || 5,
      status: normalizeMatchStatus(data.status),
      teamA: data.team_a || [],
      teamB: data.team_b || []
    };
  },

  async recordMatchActa(
    matchId: string,
    scoreA: number,
    scoreB: number,
    stats: Record<string, { goals: number; assists: number; ownGoals: number; rating?: number; saves?: number; matchesPlayed?: number; }>
  ): Promise<{ success: boolean; match?: PachangaMatch }> {
    const hasRatings = Object.values(stats).some(st => st.rating !== undefined && Number(st.rating) > 0);
    const newStatus = hasRatings ? 'scored' : 'voting';

    // 1. Guardar fotos de alineaciones y actualizar resultado y estado en la tabla pachangas
    await this.takeLineupSnapshots(matchId);
    let { data: updatedMatch, error: matchErr } = await supabase
      .from('pachangas')
      .update({
        score_a: scoreA,
        score_b: scoreB,
        player_stats: stats,
        status: newStatus
      })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (matchErr && (matchErr.code === '23514' || matchErr.message?.includes('pachangas_status_check'))) {
      const fallbackStatus = newStatus === 'scored' ? 'scored' : 'closed';
      const retry = await supabase
        .from('pachangas')
        .update({
          score_a: scoreA,
          score_b: scoreB,
          player_stats: stats,
          status: fallbackStatus
        })
        .eq('id', matchId)
        .select()
        .maybeSingle();

      if (!retry.error) {
        updatedMatch = retry.data;
        matchErr = null;
      }
    }

    if (matchErr) {
      console.error('Error updating match with acta:', matchErr);
    }

    // 2. Actualizar estadísticas y precio de cada jugador solo si el acta ya queda puntuada ('scored') y es partido oficial
    if (newStatus === 'scored' && updatedMatch?.is_official !== false) {
    try {
      const { data: currentPlayers } = await supabase.from('players').select('*');
      if (currentPlayers) {
        // Preparar input para el motor de puntuación
        const teamA: string[] = Array.isArray(updatedMatch?.team_a) ? updatedMatch.team_a : [];
        const teamB: string[] = Array.isArray(updatedMatch?.team_b) ? updatedMatch.team_b : [];

        const statsInput: Record<string, any> = {};
        const currentPrices: Record<string, number> = {};

        for (const [pId, st] of Object.entries(stats)) {
          const p = currentPlayers.find((item: any) => item.id === pId);
          const rawPrice = Number(p?.current_price ?? 20000);
          // Detectar y convertir precios en M€ a K€
          const price = rawPrice <= 1000 ? rawPrice * 1000 : rawPrice;
          currentPrices[pId] = price;

          statsInput[pId] = {
            playerId: pId,
            team: teamA.includes(pId) ? 'A' : 'B',
            goals: st.goals || 0,
            assists: st.assists || 0,
            ownGoals: st.ownGoals || 0,
            saves: st.saves || 0,
          };
        }

        const playerScores = calculateMatchScores({
          scoreA,
          scoreB,
          stats: statsInput,
          currentPrices,
        });

        for (const [pId, sc] of Object.entries(playerScores)) {
          const p = currentPlayers.find((item: any) => item.id === pId);
          if (!p) continue;

          const st = stats[pId];
          const currentStats = p.stats || { goals: 0, assists: 0, ownGoals: 0, saves: 0, matchesPlayed: 0 };
          const newStats = {
            ...currentStats,
            goals: (currentStats.goals || 0) + (st.goals || 0),
            assists: (currentStats.assists || 0) + (st.assists || 0),
            ownGoals: (currentStats.ownGoals || 0) + (st.ownGoals || 0),
            saves: (currentStats.saves || 0) + Math.min(3, st.saves || 0),
            matchesPlayed: (currentStats.matchesPlayed || 0) + 1
          };

          const rawCurrentPrice = Number(p.current_price ?? 20000);
          const currentPrice = rawCurrentPrice <= 1000 ? rawCurrentPrice * 1000 : rawCurrentPrice;

          await supabase
            .from('players')
            .update({
              stats: newStats,
              previous_price: currentPrice,
              current_price: sc.newPrice,
              price_change_pct: sc.priceChangePct,
            })
            .eq('id', pId);
        }

        // 3. Actualizar puntos de TODOS los managers en Supabase
        const { data: allProfiles } = await supabase.from('profiles').select('*');
        if (allProfiles && allProfiles.length > 0) {
          for (const prof of allProfiles) {
            const starterIds: string[] = Array.isArray(prof.starter_player_ids)
              ? prof.starter_player_ids
              : (Array.isArray(prof.starterPlayerIds) ? prof.starterPlayerIds : []);
            const captainId = prof.captain_id ?? prof.captainId ?? null;

            const { totalPoints: matchPoints } = calculateManagerPoints(
              { starters: starterIds, captainId },
              playerScores
            );

            const currentTotal = Number(prof.total_points || 0);
            const newTotal = currentTotal + matchPoints;

            try {
              await supabase
                .from('profiles')
                .update({
                  last_match_points: matchPoints,
                  total_points: newTotal
                })
                .eq('id', prof.id);
            } catch (err) {
              console.warn(`Error updating points in Supabase for ${prof.name}:`, err);
            }
          }
        }

        await this.syncCurrentUser();
      }
    } catch (e) {
      console.error('Error updating player stats in Supabase:', e);
    }
    }

    return { success: !matchErr, match: updatedMatch as any };
  },

  async takeLineupSnapshots(matchId: string): Promise<void> {
    try {
      const { data: profiles } = await supabase.from('profiles').select('*');
      if (!profiles) return;
      const snapshots: Record<string, LineupSnapshot> = {};
      for (const prof of profiles) {
        const starters = Array.isArray(prof.starter_player_ids)
          ? prof.starter_player_ids
          : (Array.isArray(prof.starterPlayerIds) ? prof.starterPlayerIds : []);
        snapshots[prof.id] = {
          starters,
          captainId: prof.captain_id ?? prof.captainId ?? null
        };
      }
      await supabase.from('pachangas').update({
        lineup_snapshots: snapshots
      }).eq('id', matchId);
    } catch (e) {
      console.warn('Error taking lineup snapshots:', e);
    }
  },

  async submitRankingVote(
    matchId: string,
    voterPlayerId: string,
    ranking: string[]
  ): Promise<{ success: boolean; message: string }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const convocados = [...(match.teamA || []), ...(match.teamB || [])];
    if (!convocados.includes(voterPlayerId)) {
      return { success: false, message: 'No estás convocado a este partido.' };
    }

    if (ranking.includes(voterPlayerId)) {
      return { success: false, message: 'No puedes votarte a ti mismo en el ranking.' };
    }

    const otherConvocados = convocados.filter(id => id !== voterPlayerId);
    const rankingSet = new Set(ranking);
    if (rankingSet.size !== ranking.length) {
      return { success: false, message: 'El ranking no puede tener posiciones repetidas.' };
    }
    if (ranking.length !== otherConvocados.length || !otherConvocados.every(id => rankingSet.has(id))) {
      return { success: false, message: 'Debes ordenar a todos los demás participantes sin dejar a ninguno fuera.' };
    }

    const currentVotes = match.rawVotes || {};
    const updatedVotes = {
      ...currentVotes,
      [voterPlayerId]: ranking
    };

    const { error } = await supabase
      .from('pachangas')
      .update({ raw_votes: updatedVotes })
      .eq('id', matchId);

    if (error) {
      console.error('Error saving raw votes:', error);
      return { success: false, message: error.message || 'Error al guardar ranking.' };
    }

    return { success: true, message: '¡Tu ranking de votos ha sido guardado exitosamente!' };
  },

  async getRankingVoteForUser(matchId: string, voterPlayerId: string): Promise<string[] | null> {
    const match = await this.getMatch(matchId);
    if (!match || !match.rawVotes) return null;
    return match.rawVotes[voterPlayerId] || null;
  },

  async submitCorrectionRequest(
    matchId: string,
    userId: string,
    playerId: string,
    description: string
  ): Promise<{ success: boolean; message: string }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const newRequest: CorrectionRequest = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `corr-${Date.now()}`,
      matchId,
      userId,
      playerId,
      description,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    const updatedCorrections = [...(match.corrections || []), newRequest];
    const { error } = await supabase
      .from('pachangas')
      .update({ corrections: updatedCorrections })
      .eq('id', matchId);

    if (error) {
      return { success: false, message: error.message };
    }
    return { success: true, message: 'Petición de corrección enviada al administrador.' };
  },

  async reviewCorrectionRequest(
    matchId: string,
    correctionId: string,
    newStatus: 'approved' | 'rejected'
  ): Promise<{ success: boolean; message: string }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const corrections = (match.corrections || []).map(c =>
      c.id === correctionId ? { ...c, status: newStatus } : c
    );

    const { error } = await supabase
      .from('pachangas')
      .update({ corrections })
      .eq('id', matchId);

    if (error) {
      return { success: false, message: error.message };
    }
    return { success: true, message: `Petición marcada como ${newStatus === 'approved' ? 'aprobada' : 'rechazada'}.` };
  },

  async addMatchEvent(
    matchId: string,
    eventData: Omit<MatchEvent, 'id' | 'createdAt'>
  ): Promise<{ success: boolean; message: string; match?: PachangaMatch }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const newEvent: MatchEvent = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `ev-${Date.now()}`,
      ...eventData,
      createdAt: new Date().toISOString()
    };

    const updatedEvents = [...(match.events || []), newEvent];
    const allConvocados = [...(match.teamA || []), ...(match.teamB || [])];
    const { scoreA, scoreB, stats } = computeStatsAndScoreFromEvents(updatedEvents, allConvocados);

    // Si el partido estaba en upcoming o created, al apuntar el primer evento pasa a 'live'
    const newStatus = (match.status === 'upcoming' || match.status === 'created') ? 'live' : match.status;

    let { data, error } = await supabase
      .from('pachangas')
      .update({
        events: updatedEvents,
        score_a: scoreA,
        score_b: scoreB,
        player_stats: stats,
        status: newStatus
      })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error && (error.code === '23514' || error.message?.includes('pachangas_status_check'))) {
      const fallbackStatus = newStatus === 'live' ? 'open' : newStatus;
      const retry = await supabase
        .from('pachangas')
        .update({
          events: updatedEvents,
          score_a: scoreA,
          score_b: scoreB,
          player_stats: stats,
          status: fallbackStatus
        })
        .eq('id', matchId)
        .select()
        .maybeSingle();
      if (!retry.error) {
        data = retry.data;
        error = null;
      }
    }

    if (error) {
      console.error('Error adding match event:', error);
      return { success: false, message: error.message };
    }

    return { success: true, message: 'Evento registrado con éxito.', match: data as any };
  },

  async undoLastMatchEvent(matchId: string): Promise<{ success: boolean; message: string; match?: PachangaMatch }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };
    if (!match.events || match.events.length === 0) {
      return { success: false, message: 'No hay eventos para deshacer.' };
    }

    const updatedEvents = match.events.slice(0, -1);
    const allConvocados = [...(match.teamA || []), ...(match.teamB || [])];
    const { scoreA, scoreB, stats } = computeStatsAndScoreFromEvents(updatedEvents, allConvocados);

    const { data, error } = await supabase
      .from('pachangas')
      .update({
        events: updatedEvents,
        score_a: scoreA,
        score_b: scoreB,
        player_stats: stats
      })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error) {
      console.error('Error undoing match event:', error);
      return { success: false, message: error.message };
    }

    return { success: true, message: 'Último evento deshecho.', match: data as any };
  },

  async setMatchLive(matchId: string): Promise<{ success: boolean; message: string }> {
    return this.updateMatchStatus(matchId, 'live').then(m => ({ success: !!m, message: 'Partido en juego (Modo Directo activado).' }));
  },

  async finishMatchForVerification(matchId: string): Promise<{ success: boolean; message: string }> {
    const res = await this.updateMatchStatus(matchId, 'closed');
    return { success: !!res, message: 'Partido finalizado. Modo directo cerrado y acta enviada a verificación.' };
  },

  async updateMatchEvent(
    matchId: string,
    eventId: string,
    updatedFields: Partial<MatchEvent>
  ): Promise<{ success: boolean; message: string; match?: PachangaMatch }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const events = (match.events || []).map(ev => ev.id === eventId ? { ...ev, ...updatedFields } : ev);
    const allConvocados = [...(match.teamA || []), ...(match.teamB || [])];
    const { scoreA, scoreB, stats } = computeStatsAndScoreFromEvents(events, allConvocados);

    const { data, error } = await supabase
      .from('pachangas')
      .update({
        events,
        score_a: scoreA,
        score_b: scoreB,
        player_stats: stats
      })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error) {
      console.error('Error updating match event:', error);
      return { success: false, message: error.message };
    }

    return { success: true, message: 'Evento actualizado.', match: data as any };
  },

  async deleteMatchEvent(
    matchId: string,
    eventId: string
  ): Promise<{ success: boolean; message: string; match?: PachangaMatch }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const events = (match.events || []).filter(ev => ev.id !== eventId);
    const allConvocados = [...(match.teamA || []), ...(match.teamB || [])];
    const { scoreA, scoreB, stats } = computeStatsAndScoreFromEvents(events, allConvocados);

    const { data, error } = await supabase
      .from('pachangas')
      .update({
        events,
        score_a: scoreA,
        score_b: scoreB,
        player_stats: stats
      })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error) {
      console.error('Error deleting match event:', error);
      return { success: false, message: error.message };
    }

    return { success: true, message: 'Evento eliminado del acta.', match: data as any };
  },

  async verifyAndOpenVoting(
    matchId: string,
    verifiedEvents: MatchEvent[]
  ): Promise<{ success: boolean; message: string }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    const allConvocados = [...(match.teamA || []), ...(match.teamB || [])];
    const { scoreA, scoreB, stats } = computeStatsAndScoreFromEvents(verifiedEvents, allConvocados);

    let { data, error } = await supabase
      .from('pachangas')
      .update({
        events: verifiedEvents,
        score_a: scoreA,
        score_b: scoreB,
        player_stats: stats,
        status: 'voting'
      })
      .eq('id', matchId)
      .select()
      .maybeSingle();

    if (error && (error.code === '23514' || error.message?.includes('pachangas_status_check'))) {
      const retry = await supabase
        .from('pachangas')
        .update({
          events: verifiedEvents,
          score_a: scoreA,
          score_b: scoreB,
          player_stats: stats,
          status: 'closed'
        })
        .eq('id', matchId)
        .select()
        .maybeSingle();
      if (!retry.error) {
        data = retry.data;
        error = null;
      }
    }

    if (error) {
      console.error('Error approving match events and opening voting:', error);
      return { success: false, message: error.message };
    }

    return { success: true, message: '¡Acta verificada y aprobada! Se abren las votaciones para todos los convocados.' };
  },

  async publishFinalMatchResults(matchId: string): Promise<{ success: boolean; message: string }> {
    const match = await this.getMatch(matchId);
    if (!match) return { success: false, message: 'Partido no encontrado.' };

    try {
      const { data: currentPlayers } = await supabase.from('players').select('*');
      if (!currentPlayers) throw new Error('No se pudieron obtener los jugadores.');

      const teamA: string[] = match.teamA || [];
      const teamB: string[] = match.teamB || [];
      const stats: Record<string, any> = match.playerStats || {};
      const statsInput: Record<string, any> = {};
      const currentPrices: Record<string, number> = {};

      for (const [pId, stVal] of Object.entries(stats)) {
        const st = stVal as any;
        const p = currentPlayers.find((item: any) => item.id === pId);
        const rawPrice = Number(p?.current_price ?? 20000);
        const price = rawPrice <= 1000 ? rawPrice * 1000 : rawPrice;
        currentPrices[pId] = price;

        statsInput[pId] = {
          playerId: pId,
          team: teamA.includes(pId) ? 'A' : 'B',
          goals: st.goals || 0,
          assists: st.assists || 0,
          ownGoals: st.ownGoals || 0,
          saves: st.saves || 0,
        };
      }

      const playerScores = calculateMatchScores({
        scoreA: match.scoreA || 0,
        scoreB: match.scoreB || 0,
        stats: statsInput,
        votesByVoter: match.rawVotes || {},
        currentPrices,
      });

      // Actualizar jugadores
      const updatedPlayerStats = { ...(match.playerStats || {}) };
      for (const [pId, sc] of Object.entries(playerScores)) {
        updatedPlayerStats[pId] = {
          ...(updatedPlayerStats[pId] || { goals: 0, assists: 0, ownGoals: 0, saves: 0 }),
          rating: Math.round(sc.votesPoints * 100) / 100
        };

        if (match.isOfficial === false) continue;

        const p = currentPlayers.find((item: any) => item.id === pId);
        if (!p) continue;

        const st = stats[pId] || { goals: 0, assists: 0, ownGoals: 0, saves: 0 };
        const currentStats = p.stats || { goals: 0, assists: 0, ownGoals: 0, saves: 0, matchesPlayed: 0 };
        const newStats = {
          ...currentStats,
          goals: (currentStats.goals || 0) + (st.goals || 0),
          assists: (currentStats.assists || 0) + (st.assists || 0),
          ownGoals: (currentStats.ownGoals || 0) + (st.ownGoals || 0),
          saves: (currentStats.saves || 0) + Math.min(3, st.saves || 0),
          matchesPlayed: (currentStats.matchesPlayed || 0) + 1
        };

        const rawCurrentPrice = Number(p.current_price ?? 20000);
        const currentPrice = rawCurrentPrice <= 1000 ? rawCurrentPrice * 1000 : rawCurrentPrice;
        const prevCount = Number(p.ratings_count ?? 0);
        const prevAvg = Number(p.average_rating ?? 0);
        const newCount = prevCount + 1;
        const newAvg = Math.round((((prevAvg * prevCount) + sc.votesPoints) / newCount) * 10) / 10;

        await supabase
          .from('players')
          .update({
            stats: newStats,
            previous_price: currentPrice,
            current_price: sc.newPrice,
            price_change_pct: sc.priceChangePct,
            average_rating: newAvg,
            ratings_count: newCount
          })
          .eq('id', pId);
      }

      // Actualizar puntuaciones de mánagers con snapshots (solo en partidos oficiales)
      if (match.isOfficial !== false) {
        const { data: allProfiles } = await supabase.from('profiles').select('*');
        if (allProfiles && allProfiles.length > 0) {
          for (const prof of allProfiles) {
            const snapshot = match.lineupSnapshots?.[prof.id];
            const starterIds: string[] = snapshot?.starters ?? (
              Array.isArray(prof.starter_player_ids)
                ? prof.starter_player_ids
                : (Array.isArray(prof.starterPlayerIds) ? prof.starterPlayerIds : [])
            );
            const captainId = snapshot?.captainId ?? (prof.captain_id ?? prof.captainId ?? null);

            const { totalPoints: matchPoints } = calculateManagerPoints(
              { starters: starterIds, captainId },
              playerScores
            );

            const currentTotal = Number(prof.total_points || 0);
            const newTotal = currentTotal + matchPoints;

            await supabase
              .from('profiles')
              .update({
                last_match_points: matchPoints,
                total_points: newTotal
              })
              .eq('id', prof.id);
          }
        }
      }

      // Cerrar y publicar partido
      await supabase
        .from('pachangas')
        .update({
          status: 'scored',
          player_stats: updatedPlayerStats
        })
        .eq('id', matchId);

      await this.syncCurrentUser();
      return {
        success: true,
        message: match.isOfficial === false
          ? '¡Partido de prueba finalizado! Las puntuaciones simuladas se han guardado sin afectar a la liga ni al mercado.'
          : '¡Resultados oficiales publicados con éxito!'
      };
    } catch (e: any) {
      console.error('Error publishing match results:', e);
      return { success: false, message: e.message || 'Error al publicar resultados.' };
    }
  },

  async recalculateMarketFromMatches(): Promise<{ success: boolean; message: string }> {
    try {
      const [{ data: currentPlayers, error: pErr }, matches] = await Promise.all([
        supabase.from('players').select('*'),
        this.getMatches()
      ]);

      if (pErr || !currentPlayers) {
        return { success: false, message: 'No se pudieron cargar los jugadores.' };
      }

      const finishedMatches = matches
        .filter(m => m.isOfficial !== false && (m.status === 'scored' || m.status === 'published'))
        .sort((a, b) => a.date.localeCompare(b.date));

      if (finishedMatches.length === 0) {
        return { success: false, message: 'No hay partidos publicados para recalcular el mercado.' };
      }

      const runningPrices: Record<string, number> = {};
      const previousPrices: Record<string, number> = {};
      const lastChangePct: Record<string, number> = {};
      const totalPointsSum: Record<string, number> = {};
      const matchesPlayedCount: Record<string, number> = {};

      currentPlayers.forEach((p: any) => {
        runningPrices[p.id] = 20000;
        previousPrices[p.id] = 20000;
        lastChangePct[p.id] = 0;
        totalPointsSum[p.id] = 0;
        matchesPlayedCount[p.id] = 0;
      });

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
            // Reconstruir votos normalizados a partir del rating guardado para respetar 50% votos + 50% stats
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
          currentPrices: runningPrices,
        });

        for (const [pId, sc] of Object.entries(scores)) {
          previousPrices[pId] = runningPrices[pId] ?? 20000;
          runningPrices[pId] = sc.newPrice;
          lastChangePct[pId] = Math.round(sc.priceChangePct * 100) / 100;
          totalPointsSum[pId] = (totalPointsSum[pId] ?? 0) + sc.totalPoints;
          matchesPlayedCount[pId] = (matchesPlayedCount[pId] ?? 0) + 1;
        }
      }

      await Promise.all(
        currentPlayers.map((p: any) => {
          const count = matchesPlayedCount[p.id] ?? 0;
          const totalPts = totalPointsSum[p.id] ?? 0;
          const avgPts = count > 0 ? Math.round((totalPts / count) * 10) / 10 : 0;
          return supabase
            .from('players')
            .update({
              previous_price: previousPrices[p.id] ?? 20000,
              current_price: runningPrices[p.id] ?? 20000,
              price_change_pct: lastChangePct[p.id] ?? 0,
              average_rating: avgPts,
              ratings_count: count,
            })
            .eq('id', p.id);
        })
      );

      return {
        success: true,
        message: `Valores de mercado recalculados correctamente a partir de ${finishedMatches.length} partido(s) oficial(es).`
      };
    } catch (e: any) {
      console.error('Error recalculating market prices:', e);
      return { success: false, message: e.message || 'Error al recalcular el mercado.' };
    }
  },

  isUserGuest(username?: string | null): boolean {
    if (!username) return false;
    const clean = username.trim().toLowerCase();
    const players = getStorage<Player[]>('players', []);
    if (players.some(p => p.name.toLowerCase() === clean && p.isGuest)) return true;
    return false;
  },

  async submitRatings(matchId: string, voterUsername: string, ratings: Record<string, number>): Promise<{ success: boolean; message: string }> {
    try {
      const { data: currentPlayers } = await supabase.from('players').select('*');
      if (currentPlayers) {
        for (const [pId, ratingVal] of Object.entries(ratings)) {
          const p = currentPlayers.find((item: any) => item.id === pId);
          if (p && Number(ratingVal) > 0) {
            if (p.name.toLowerCase() === voterUsername.toLowerCase()) {
              throw new Error('No puedes votar por ti mismo.');
            }
            const prevTotal = (p.average_rating || 0) * (p.ratings_count || 0);
            const newCount = (p.ratings_count || 0) + 1;
            const newAvg = Math.round(((prevTotal + Number(ratingVal)) / newCount) * 10) / 10;

            await supabase
              .from('players')
              .update({
                average_rating: newAvg,
                ratings_count: newCount
              })
              .eq('id', pId);
          }
        }
      }
      return { success: true, message: '¡Calificaciones guardadas exitosamente!' };
    } catch (e: any) {
      console.error('Error submitting ratings:', e);
      return { success: false, message: 'Error al guardar calificaciones.' };
    }
  },

  async getUserRatingsForMatch(matchId: string, voterUsername: string): Promise<Record<string, number>> {
    return {};
  },

  async checkAndResetAnnualLeaderboard(rawProfiles?: any[]): Promise<boolean> {
    try {
      const currentYear = new Date().getFullYear();

      let profiles = rawProfiles;
      if (!profiles) {
        const { data } = await supabase.from('profiles').select('*');
        profiles = data || [];
      }

      const hasPendingPoints = profiles.some(
        (p: any) => Number(p.total_points || 0) !== 0 || Number(p.last_match_points || 0) !== 0
      );
      if (!hasPendingPoints) return false;

      // Comprobar si hay algún partido oficial puntuado/publicado en el año actual
      const { data: matchRows } = await supabase
        .from('pachangas')
        .select('date, status, is_official');

      const finishedStatuses = ['scored', 'published'];
      const finishedMatches = (matchRows || []).filter((m: any) =>
        m.is_official !== false && finishedStatuses.includes(normalizeMatchStatus(m.status)) && m.date
      );

      const hasFinishedInCurrentYear = finishedMatches.some((m: any) => {
        const y = Number(String(m.date).split('-')[0]);
        return y === currentYear;
      });

      if (hasFinishedInCurrentYear) return false;

      const pastYears = finishedMatches
        .map((m: any) => Number(String(m.date).split('-')[0]))
        .filter((y: number) => !isNaN(y) && y < currentYear);

      // Si no hay partidos de años anteriores ni partidos en este año, no reseteamos por si acaso,
      // salvo que ya haya habido temporada previa registrada.
      if (pastYears.length === 0) return false;

      const championYear = Math.max(...pastYears);

      // Determinar el campeón del año que terminó (mayor total_points > 0)
      const sorted = [...profiles]
        .map((p: any) => ({
          id: p.id,
          username: p.name || 'Mánager',
          points: Number(p.total_points || 0)
        }))
        .sort((a, b) => b.points - a.points);

      const topPoints = sorted[0]?.points ?? 0;
      if (topPoints > 0) {
        const winners = sorted.filter(u => u.points === topPoints);
        const existingChamps = getStorage<SeasonChampion[]>('season_champions', []);
        const updatedChamps = [...existingChamps];

        for (const w of winners) {
          if (!updatedChamps.some(c => c.year === championYear && c.userId === w.id)) {
            updatedChamps.push({
              year: championYear,
              userId: w.id,
              username: w.username,
              points: w.points
            });
            try {
              await supabase.from('user_notifications').insert({
                user_id: w.id,
                title: `🏆 Campeón Liga ${championYear}`,
                message: `${w.username} ganó la liga ${championYear} con ${w.points} pts.`,
                type: 'season_champion',
                amount: w.points,
                read: false
              });
            } catch {
              // Ignorar si la tabla user_notifications no existe aún
            }
          }
        }
        updatedChamps.sort((a, b) => b.year - a.year);
        setStorage('season_champions', updatedChamps);
      }

      // Reiniciar únicamente los puntos fantasy de la liga de los mánagers (NO jugadores ni presupuestos)
      await Promise.all(
        profiles.map((p: any) =>
          supabase
            .from('profiles')
            .update({ total_points: 0, last_match_points: 0 })
            .eq('id', p.id)
        )
      );

      const cur = this.getCurrentUser();
      if (cur) {
        cur.totalPoints = 0;
        cur.lastMatchPoints = 0;
        setStorage('session_user', cur);
      }

      return true;
    } catch (e) {
      console.warn('Error checking annual leaderboard reset:', e);
      return false;
    }
  },

  async getSeasonChampions(): Promise<SeasonChampion[]> {
    const map = new Map<string, SeasonChampion>();
    const localChamps = getStorage<SeasonChampion[]>('season_champions', []);
    localChamps.forEach(c => map.set(`${c.year}-${c.userId}`, c));

    try {
      const { data, error } = await supabase
        .from('user_notifications')
        .select('*')
        .eq('type', 'season_champion')
        .order('created_at', { ascending: false });

      if (!error && data) {
        data.forEach((n: any) => {
          const yearMatch = String(n.title || '').match(/(\d{4})/);
          const year = yearMatch ? Number(yearMatch[1]) : new Date(n.created_at).getFullYear() - 1;
          const nameMatch = String(n.message || '').match(/^(.+?)\s+ganó la liga/);
          const username = nameMatch ? nameMatch[1] : 'Campeón';
          const userId = n.user_id || n.userId || username;
          const points = Number(n.amount ?? 0);
          const key = `${year}-${userId}`;
          if (!map.has(key)) {
            map.set(key, { year, userId, username, points });
          }
        });
      }
    } catch {
      // Ignorar si la tabla no existe
    }

    return Array.from(map.values()).sort((a, b) => b.year - a.year || b.points - a.points);
  },

  async getLeaderboard(): Promise<UserAccount[]> {
    const { data, error } = await supabase
      .from('profiles')
      .select('*');

    if (error) {
      console.error('Error fetching leaderboard from Supabase:', error);
      const cur = this.getCurrentUser();
      return cur ? [cur] : [];
    }

    let rawList = data || [];
    const didReset = await this.checkAndResetAnnualLeaderboard(rawList);
    if (didReset) {
      rawList = rawList.map((p: any) => ({ ...p, total_points: 0, last_match_points: 0 }));
    }

    const list = rawList.map((p: any) => mapProfileToUser(p));

    // Si por cualquier motivo el usuario local no estuviera devuelto en la lista, añadirlo
    const cur = this.getCurrentUser();
    if (cur && !list.some(u => u.id === cur.id || u.username.toLowerCase() === cur.username.toLowerCase())) {
      list.push(cur);
    }

    return list.sort((a, b) => b.totalPoints - a.totalPoints);
  },

  async recordBudgetTransaction(payload: Omit<BudgetTransaction, 'id' | 'createdAt'>): Promise<BudgetTransaction> {
    const tx: BudgetTransaction = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `tx-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      ...payload,
      createdAt: new Date().toISOString()
    };

    // Guardar en localStorage
    const local = getStorage<BudgetTransaction[]>('budget_transactions', []);
    setStorage('budget_transactions', [tx, ...local]);

    // Guardar en Supabase
    try {
      await supabase
        .from('budget_transactions')
        .insert({
          id: tx.id,
          user_id: tx.userId,
          username: tx.username,
          type: tx.type,
          description: tx.description,
          player_name: tx.playerName || null,
          amount: tx.amount,
          previous_budget: tx.previousBudget,
          new_budget: tx.newBudget,
          created_at: tx.createdAt
        });
    } catch (e) {
      console.warn('Could not save budget transaction to Supabase (using localStorage):', e);
    }

    return tx;
  },

  async getBudgetTransactions(): Promise<BudgetTransaction[]> {
    let supabaseTxs: BudgetTransaction[] = [];
    try {
      const { data, error } = await supabase
        .from('budget_transactions')
        .select('*')
        .order('created_at', { ascending: false });

      if (!error && data) {
        supabaseTxs = data.map((d: any) => ({
          id: d.id,
          userId: d.user_id || d.userId,
          username: d.username,
          type: d.type as BudgetTransactionType,
          description: d.description,
          playerName: d.player_name || d.playerName,
          amount: Number(d.amount),
          previousBudget: Number(d.previous_budget ?? d.previousBudget),
          newBudget: Number(d.new_budget ?? d.newBudget),
          createdAt: d.created_at || d.createdAt
        }));
      }
    } catch (e) {
      console.warn('Error fetching budget transactions from Supabase:', e);
    }

    const localTxs = getStorage<BudgetTransaction[]>('budget_transactions', []);

    // Combinar sin duplicados por id
    const map = new Map<string, BudgetTransaction>();
    supabaseTxs.forEach(tx => map.set(tx.id, tx));
    localTxs.forEach(tx => {
      if (!map.has(tx.id)) map.set(tx.id, tx);
    });

    const all = Array.from(map.values());
    all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return all;
  },

  async adjustUserBudget(
    userId: string,
    amountK: number,
    description: string,
    type: BudgetTransactionType = 'adjustment'
  ): Promise<{ success: boolean; message: string; transaction?: BudgetTransaction }> {
    try {
      const { data: profile, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .single();

      if (error || !profile) {
        return { success: false, message: 'Usuario no encontrado en la base de datos.' };
      }

      const rawPrev = Number(profile.budget ?? 100000);
      const prevBudget = rawPrev;
      const newBudget = Math.round((prevBudget + amountK) * 10) / 10;

      if (newBudget < 0) {
        return { success: false, message: 'El saldo del usuario no puede quedar en negativo.' };
      }

      const { error: updateErr } = await supabase
        .from('profiles')
        .update({ budget: newBudget })
        .eq('id', userId);

      if (updateErr) throw updateErr;

      // Si es el usuario logueado en sesión, sincronizar
      const currentUser = this.getCurrentUser();
      if (currentUser && currentUser.id === userId) {
        currentUser.budget = newBudget;
        setStorage('session_user', currentUser);
      }

      const tx = await this.recordBudgetTransaction({
        userId,
        username: profile.name || 'Usuario',
        type,
        description: description || 'Ajuste manual de presupuesto',
        amount: amountK,
        previousBudget: prevBudget,
        newBudget: newBudget
      });

      // Notificar al usuario afectado de forma inmediata
      const isPositive = amountK > 0;
      const title = isPositive ? '¡Ingreso de presupuesto!' : 'Ajuste de presupuesto aplicado';
      const formattedAmount = (Math.abs(amountK) >= 1000)
        ? `${(Math.abs(amountK) / 1000).toLocaleString('es-ES', { maximumFractionDigits: 2 })} M€`
        : `${Math.abs(amountK).toLocaleString('es-ES')} K€`;
      const formattedTotal = (newBudget >= 1000)
        ? `${(newBudget / 1000).toLocaleString('es-ES', { maximumFractionDigits: 2 })} M€`
        : `${newBudget.toLocaleString('es-ES')} K€`;

      const notifMsg = `El administrador ha aplicado un ajuste de ${isPositive ? '+' : '-'}${formattedAmount} con el motivo: "${description || 'Ajuste de saldo'}". Tu nuevo presupuesto disponible es de ${formattedTotal}.`;

      await this.createNotification({
        userId,
        title,
        message: notifMsg,
        type: 'budget_adjustment',
        amount: amountK
      });

      return { success: true, message: 'Presupuesto ajustado y usuario notificado correctamente.', transaction: tx };
    } catch (e: any) {
      console.error('Error adjusting budget:', e);
      return { success: false, message: e.message || 'Error al ajustar presupuesto.' };
    }
  },

  async createNotification(payload: Omit<UserNotification, 'id' | 'createdAt' | 'read'>): Promise<UserNotification> {
    const notif: UserNotification = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `notif-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      ...payload,
      read: false,
      createdAt: new Date().toISOString()
    };

    // Guardar en localStorage
    const local = getStorage<UserNotification[]>('user_notifications', []);
    setStorage('user_notifications', [notif, ...local]);

    // Guardar en Supabase
    try {
      await supabase
        .from('user_notifications')
        .insert({
          id: notif.id,
          user_id: notif.userId,
          title: notif.title,
          message: notif.message,
          type: notif.type,
          amount: notif.amount ?? null,
          read: false,
          created_at: notif.createdAt
        });
    } catch (e) {
      console.warn('Could not save notification to Supabase (using localStorage):', e);
    }

    return notif;
  },

  async getUserNotifications(userId: string): Promise<UserNotification[]> {
    let supabaseNotifs: UserNotification[] = [];
    try {
      const { data, error } = await supabase
        .from('user_notifications')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });

      if (!error && data) {
        supabaseNotifs = data.map((d: any) => ({
          id: d.id,
          userId: d.user_id || d.userId,
          title: d.title,
          message: d.message,
          type: d.type,
          amount: d.amount ? Number(d.amount) : undefined,
          read: Boolean(d.read),
          createdAt: d.created_at || d.createdAt
        }));
      }
    } catch (e) {
      console.warn('Error fetching notifications from Supabase:', e);
    }

    const localNotifs = getStorage<UserNotification[]>('user_notifications', [])
      .filter(n => n.userId === userId);

    const map = new Map<string, UserNotification>();
    supabaseNotifs.forEach(n => map.set(n.id, n));
    localNotifs.forEach(n => {
      if (!map.has(n.id)) map.set(n.id, n);
    });

    const all = Array.from(map.values());
    all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return all;
  },

  async markNotificationAsRead(notificationId: string): Promise<void> {
    const local = getStorage<UserNotification[]>('user_notifications', []);
    const updated = local.map(n => n.id === notificationId ? { ...n, read: true } : n);
    setStorage('user_notifications', updated);

    try {
      await supabase
        .from('user_notifications')
        .update({ read: true })
        .eq('id', notificationId);
    } catch (e) {
      console.warn('Could not update notification in Supabase:', e);
    }
  }
};
