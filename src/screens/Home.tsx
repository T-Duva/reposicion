import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FocusField } from '../components/FocusField'
import { MarqueeName } from '../components/MarqueeName'
import { DateBar, ensureOrder, todayISO } from '../components/DateBar'
import { enterTo } from '../lib/keys'
import { newId } from '../lib/id'
import { nameMatchesQuery } from '../lib/nameFilter'
import { productNameFromStockPlus } from '../lib/stockAddFromFilter'
import { parseArNumber } from '../lib/format'
import { DEFAULT_RUBROS, isDefaultRubro } from '../lib/stockRubros'
import {
  clearStockPendingAdds,
  commitStockDraftsBestEffort,
  commitStockDraftsFromDb,
  commitStockDraftsNow,
  loadStockDraftNames,
  registerStockDraftCommitter,
  registerStockPendingAddsFlusher,
  saveStockDraftNames,
} from '../lib/stockDraftFlush'
import { stockCatalogReconcilePatches } from '../lib/localDb'
import { addDepotIngress, depotQtyFor, miniQtyFor, withDepotQty } from '../lib/stockQty'
import { useApp } from '../state/store'
import type { Patch, StockItem } from '../types'

function stockItemLabel(item: StockItem, productName?: string): string {
  const fromItem = (item.label || '').trim()
  if (fromItem) return fromItem
  return (productName || '').trim()
}

type HomeMode = 'view' | 'ingest'

export function Home({ mode = 'view' }: { mode?: HomeMode }) {
  const db = useApp((s) => s.db)
  const user = useApp((s) => s.user)
  const apply = useApp((s) => s.apply)
  const applyAll = useApp((s) => s.applyAll)
  const orderId = useApp((s) => s.orderId)
  const connected = useApp((s) => s.connected)
  const setOrderId = useApp((s) => s.setOrderId)
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [addingRubro, setAddingRubro] = useState(false)
  const [newRubroName, setNewRubroName] = useState('')
  const [addQ, setAddQ] = useState<Record<string, string>>({})
  const [focusItemId, setFocusItemId] = useState<string | null>(null)
  const [draftNames, setDraftNames] = useState<Record<string, string>>(() => loadStockDraftNames())
  const [ingressDraft, setIngressDraft] = useState<Record<string, string>>({})
  const [depotDraft, setDepotDraft] = useState<Record<string, string>>({})
  const addQRef = useRef(addQ)
  addQRef.current = addQ
  const draftTimerRef = useRef<Record<string, number>>({})
  // Valor mostrado al enfocar "Depósito": si no se tocó, al salir NO se reescribe (evita pisar con datos viejos).
  const depotOrigRef = useRef<Record<string, string>>({})

  const offline = !connected
  // Catálogo (alta/baja/nombre): en Stock e Ingresar stock, si hay servidor.
  // Cantidades de ingreso a depósito: solo Ingresar stock.
  const canManageCatalog = !offline
  const canEditQty = mode === 'ingest' && !offline
  const canEditDepot = !offline
  const nameReadOnly = offline
  const isIngest = mode === 'ingest'

  const flushStockEdits = () => {
    for (const t of Object.values(draftTimerRef.current)) window.clearTimeout(t)
    draftTimerRef.current = {}
    commitStockDraftsNow()
  }

  const commitItemLabelToDb = (itemId: string, rawName: string) => {
    const trimmed = rawName.trim()
    if (!trimmed) return
    const state = useApp.getState()
    if (!state.user) return
    const item = state.db.stockItems.find((s) => s.id === itemId)
    if (!item) return
    const prod = state.db.products.find((p) => p.id === item.productId)
    const patches: Patch[] = [{ op: 'upsert', col: 'stockItems', row: { ...item, label: trimmed } }]
    if (prod) {
      patches.unshift({ op: 'upsert', col: 'products', row: { ...prod, name: trimmed } })
    } else {
      patches.unshift({
        op: 'upsert',
        col: 'products',
        row: { id: item.productId, name: trimmed, createdBy: state.user, createdAt: Date.now() },
      })
    }
    state.applyAll(patches)
    setDraftNames((prev) => {
      if (!(itemId in prev)) return prev
      const next = { ...prev }
      delete next[itemId]
      saveStockDraftNames(next)
      return next
    })
  }

  const patchDraftNames = (itemId: string, name: string) => {
    const prevTimer = draftTimerRef.current[itemId]
    if (prevTimer) {
      window.clearTimeout(prevTimer)
      delete draftTimerRef.current[itemId]
    }
    setDraftNames((prev) => {
      const next = { ...prev, [itemId]: name }
      saveStockDraftNames(next)
      return next
    })
  }

  const patchAddQ = (rubroId: string, value: string) => {
    const next = { ...addQRef.current, [rubroId]: value }
    addQRef.current = next
    setAddQ(next)
  }

  // Cada vez que se abre Stock: confirmar borradores de nombres (el catálogo viene del servidor).
  useEffect(() => {
    const state = useApp.getState()
    if (!state.user || !state.connected) return
    try {
      commitStockDraftsBestEffort(state.db, state.user, (p) => state.applyAll(p), () => useApp.getState().db, {
        connected: state.connected,
      })
      const reconcile = stockCatalogReconcilePatches(useApp.getState().db)
      if (reconcile.length) state.applyAll(reconcile)
    } catch {
      /* Stock se muestra igual con lo que haya en memoria */
    }
  }, [])

  // addQ es SOLO filtro: nunca crear productos al salir / flush.
  const flushPendingAddQ = () => {}

  useEffect(() => {
    const flushDrafts = () => {
      const state = useApp.getState()
      if (!state.user || !state.connected) return
      if (commitStockDraftsFromDb(state.db, state.user, (p) => state.applyAll(p))) {
        setDraftNames({})
      }
    }
    const unregDrafts = registerStockDraftCommitter(flushDrafts)
    const unregAdds = registerStockPendingAddsFlusher(flushPendingAddQ)
    return () => {
      unregDrafts()
      unregAdds()
    }
  }, [])

  // Persistir descripciones al salir de Stock (no altas desde filtro).
  useEffect(
    () => () => {
      for (const t of Object.values(draftTimerRef.current)) window.clearTimeout(t)
      draftTimerRef.current = {}
      const state = useApp.getState()
      if (!state.user || !state.connected) return
      commitStockDraftsBestEffort(
        state.db,
        state.user,
        (p) => state.applyAll(p),
        () => useApp.getState().db,
        { connected: state.connected, force: true },
      )
    },
    [],
  )

  // Filtro en memoria solamente (no persistir como "pending add").
  useEffect(() => {
    clearStockPendingAdds()
  }, [])

  useEffect(() => {
    if (!user || !connected) return
    const have = new Set((db.rubros || []).map((r) => r.id))
    const missing = DEFAULT_RUBROS.filter((r) => !have.has(r.id))
    if (!missing.length) return
    applyAll(
      missing.map((r) => ({
        op: 'upsert' as const,
        col: 'rubros' as const,
        row: {
          id: r.id,
          name: r.name,
          sort: r.sort,
          createdBy: user,
          createdAt: Date.now(),
        },
      })),
    )
  }, [user, connected, db.rubros, applyAll])

  useEffect(() => {
    if (!user || !connected) return
    const known = new Set((db.rubros || []).map((r) => r.id))
    const missingRubroIds = new Set<string>()
    for (const item of db.stockItems || []) {
      if (!known.has(item.rubroId)) missingRubroIds.add(item.rubroId)
    }
    if (!missingRubroIds.size) return
    let nextSort = (db.rubros || []).reduce((m, r) => Math.max(m, r.sort), -1) + 1
    applyAll(
      [...missingRubroIds].map((id) => {
        const base = DEFAULT_RUBROS.find((r) => r.id === id)
        const row = {
          id,
          name: base?.name || 'Rubro recuperado',
          sort: base?.sort ?? nextSort++,
          createdBy: user,
          createdAt: Date.now(),
        }
        return { op: 'upsert' as const, col: 'rubros' as const, row }
      }),
    )
  }, [user, connected, db.rubros, db.stockItems, applyAll])

  useLayoutEffect(() => {
    if (!user) return
    const active = db.orders.find((o) => o.id === orderId)
    if (active) return
    if (!connected) {
      const today = todayISO()
      const byDate = db.orders.find((o) => o.date === today)
      if (byDate) setOrderId(byDate.id)
      else if (orderId) setOrderId(null)
      return
    }
    ensureOrder(db.orders, todayISO(), user, (p) => apply(p), setOrderId)
  }, [user, connected, db.orders, orderId, apply, setOrderId])

  const rubros = useMemo(
    () => [...(db.rubros || [])].sort((a, b) => a.sort - b.sort || a.createdAt - b.createdAt),
    [db.rubros],
  )

  const itemsByRubro = useMemo(() => {
    const map = new Map<string, StockItem[]>()
    for (const item of db.stockItems || []) {
      const list = map.get(item.rubroId) || []
      // Un renglón por id de ítem. El + puede crear otro producto con el mismo texto.
      if (list.some((s) => s.id === item.id)) continue
      list.push(item)
      map.set(item.rubroId, list)
    }
    return map
  }, [db.stockItems])

  const query = q.trim()
  const activeOrder = db.orders.find((o) => o.id === orderId)
  const activeDate = activeOrder?.date || null
  const stockDate = activeDate || todayISO()

  useEffect(() => {
    if (!activeDate || !connected) return
    const toMigrate = (db.stockItems || []).filter((item) => {
      const dated = item.qtyByDate?.[activeDate]
      if (Number.isFinite(dated)) return false
      if (item.qtyByDate && Object.keys(item.qtyByDate).length > 0) return false
      return Number(item.qty) !== 0
    })
    if (!toMigrate.length) return
    applyAll(
      toMigrate.map((item) => ({
        op: 'upsert' as const,
        col: 'stockItems' as const,
        row: {
          ...item,
          qtyByDate: { ...(item.qtyByDate || {}), [activeDate]: Number(item.qty) || 0 },
        },
      })),
    )
  }, [activeDate, connected, db.stockItems, applyAll])

  const visibleRubros = useMemo(() => {
    if (!query) return rubros
    return rubros.filter((r) => {
      const items = itemsByRubro.get(r.id) || []
      // El renglón recién creado con + no debe esconder el rubro por el filtro.
      if (focusItemId && items.some((item) => item.id === focusItemId)) return true
      return items.some((item) => {
        const name = stockItemLabel(item, db.products.find((p) => p.id === item.productId)?.name)
        return nameMatchesQuery(name, query)
      })
    })
  }, [query, rubros, itemsByRubro, db.products, focusItemId])

  const toggleRubro = (id: string) => {
    flushStockEdits()
    setOpen((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const addRubro = () => {
    if (!canManageCatalog || !user) return
    const name = newRubroName.trim()
    if (!name) return
    const exists = rubros.some((r) => r.name.toLowerCase() === name.toLowerCase())
    if (exists) {
      useApp.setState({ toast: 'Ese rubro ya está' })
      return
    }
    const sort = rubros.reduce((m, r) => Math.max(m, r.sort), -1) + 1
    const id = newId()
    apply({
      op: 'upsert',
      col: 'rubros',
      row: { id, name, sort, createdBy: user, createdAt: Date.now() },
    })
    setNewRubroName('')
    setAddingRubro(false)
    setOpen((prev) => ({ ...prev, [id]: true }))
  }

  const addBlankInRubro = (rubroId: string) => {
    if (!user) return
    if (!canManageCatalog) {
      useApp.setState({ toast: offline ? 'Sin servidor — no se puede agregar.' : 'No se puede agregar ahora.' })
      return
    }
    flushStockEdits()
    const fromFilter = productNameFromStockPlus(addQRef.current[rubroId] || '', q)
    const name = fromFilter.name
    const productId = newId()
    const itemId = newId()
    const ok = applyAll([
      {
        op: 'upsert',
        col: 'products',
        row: { id: productId, name, createdBy: user, createdAt: Date.now() },
      },
      {
        op: 'upsert',
        col: 'stockItems',
        row: {
          id: itemId,
          rubroId,
          productId,
          qty: 0,
          miniQty: 0,
          ...(name ? { label: name } : {}),
          createdBy: user,
          createdAt: Date.now(),
        },
      },
    ])
    if (!ok) return
    if (fromFilter.clearRubroFilter) patchAddQ(rubroId, '')
    // Nombre vacío: limpiar filtro global para que el renglón nuevo se vea.
    if (!name && q.trim()) setQ('')
    setOpen((prev) => ({ ...prev, [rubroId]: true }))
    setFocusItemId(itemId)
  }

  const ensureActiveStockDate = (): string | null => {
    if (!user) return null
    if (activeDate) return activeDate
    if (!connected) return todayISO()
    const iso = todayISO()
    const order = ensureOrder(db.orders, iso, user, (p) => apply(p), setOrderId)
    return order?.date ?? iso
  }

  const setQtyForItem = (item: StockItem, nextQty: number) => {
    if (!canEditQty) return
    const targetDate = ensureActiveStockDate() || stockDate
    if (nextQty <= 0) return
    const fresh = useApp.getState().db.stockItems.find((s) => s.id === item.id) || item
    apply({
      op: 'upsert',
      col: 'stockItems',
      row: addDepotIngress(fresh, targetDate, nextQty),
    })
  }

  const setDepotBalance = (item: StockItem, nextQty: number) => {
    if (!canEditDepot) return
    const targetDate = ensureActiveStockDate() || stockDate
    if (!Number.isFinite(nextQty) || nextQty < 0) return
    const fresh = useApp.getState().db.stockItems.find((s) => s.id === item.id) || item
    apply({
      op: 'upsert',
      col: 'stockItems',
      row: withDepotQty(fresh, targetDate, nextQty),
    })
  }

  const commitIngressDraft = (itemId: string) => {
    if (!canEditQty) return
    const raw = ingressDraft[itemId] || ''
    const amount = parseArNumber(raw)
    if (amount <= 0) return
    const item = useApp.getState().db.stockItems.find((s) => s.id === itemId)
    if (!item) return
    setQtyForItem(item, amount)
    setIngressDraft((prev) => {
      const next = { ...prev }
      delete next[itemId]
      return next
    })
  }

  const commitDepotDraft = (itemId: string) => {
    if (!canEditDepot) return
    if (!(itemId in depotDraft)) return
    const raw = depotDraft[itemId] || ''
    if (raw === depotOrigRef.current[itemId]) {
      delete depotOrigRef.current[itemId]
      setDepotDraft((prev) => {
        const next = { ...prev }
        delete next[itemId]
        return next
      })
      return
    }
    delete depotOrigRef.current[itemId]
    const amount = parseArNumber(raw)
    const item = useApp.getState().db.stockItems.find((s) => s.id === itemId)
    if (!item) return
    setDepotBalance(item, amount)
    setDepotDraft((prev) => {
      const next = { ...prev }
      delete next[itemId]
      return next
    })
  }

  useEffect(() => {
    if (!focusItemId) return
    const el = document.querySelector<HTMLInputElement>(`input[data-stock-item="${focusItemId}"]`)
    el?.focus()
  }, [focusItemId])

  return (
    <div className={`page stock-page${offline ? ' stock-readonly' : ''}`}>
      <div className="stock-top">
        <DateBar
          mode="create"
          label={isIngest ? 'Fecha · ingreso a depósito' : 'Fecha · cantidades del día'}
          commitOnBlur
          commitLabel="Ir"
        />
      </div>
      <header className="page-head">
        <h1>{isIngest ? 'Ingresar stock' : 'Stock'}</h1>
        <button
          type="button"
          className="btn ghost stock-add-rubro"
          aria-label="Agregar rubro"
          disabled={!canManageCatalog}
          onClick={() => {
            if (!canManageCatalog) {
              useApp.setState({ toast: 'Sin servidor — no se puede agregar.' })
              return
            }
            setAddingRubro((v) => !v)
          }}
        >
          +
        </button>
      </header>
      {!isIngest && (
        <p className="muted stock-hint">
          Acá podés agregar productos y poner el valor de depósito. Ingresar stock suma mercadería del día.
        </p>
      )}
      <div className="stock-scroll">
      <FocusField id="stock-search">
        <label className="search">
          Filtro de producto
          <input
            value={q}
            enterKeyHint="search"
            placeholder="Ej. coca"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault()
            }}
          />
        </label>
      </FocusField>
      {addingRubro && (
        <FocusField id="stock-new-rubro">
          <label className="search">
            Nuevo rubro · Enter agrega
            <input
              value={newRubroName}
              autoFocus
              enterKeyHint="go"
              placeholder="Nombre del rubro"
              onChange={(e) => setNewRubroName(e.target.value)}
              onKeyDown={enterTo(addRubro)}
            />
          </label>
        </FocusField>
      )}

      {visibleRubros.length === 0 && !query && (
        <p className="empty">No hay rubros todavía. Tocá + para agregar uno.</p>
      )}
      {visibleRubros.length === 0 && query && (
        <p className="empty">Nada coincide con «{query}».</p>
      )}

      <ul className="stock-rubros">
        {visibleRubros.map((rubro) => {
          const checked = !!open[rubro.id]
          const allItems = itemsByRubro.get(rubro.id) || []
          const typed = (addQ[rubro.id] || '').trim()
          const filterText = typed || query
          const items = filterText
            ? allItems.filter((item) => {
                if (item.id === focusItemId) return true
                const name = stockItemLabel(item, db.products.find((p) => p.id === item.productId)?.name)
                return nameMatchesQuery(name, filterText)
              })
            : allItems
          const expanded = checked || (filterText.length > 0 && items.length > 0)
          return (
            <li key={rubro.id} className={`stock-rubro ${expanded ? 'open' : ''}${filterText && items.length ? ' hit' : ''}`}>
              <div className="stock-rubro-head">
                <button
                  type="button"
                  className={`stock-check ${checked ? 'on' : 'off'}`}
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={`${checked ? 'Cerrar' : 'Abrir'} ${rubro.name}`}
                  onClick={() => toggleRubro(rubro.id)}
                />
                <button type="button" className="stock-rubro-name" onClick={() => toggleRubro(rubro.id)}>
                  {rubro.name}
                  {allItems.length > 0 && <span className="muted"> ({allItems.length})</span>}
                </button>
                {!isDefaultRubro(rubro.id) && (
                  <button
                    type="button"
                    className="icon-x"
                    aria-label={`Borrar ${rubro.name}`}
                    disabled={!canManageCatalog}
                    onClick={() => apply({ op: 'remove', col: 'rubros', id: rubro.id })}
                  >
                    ×
                  </button>
                )}
                <button
                  type="button"
                  className="btn ghost stock-add-item"
                  aria-label={`Agregar producto en ${rubro.name}`}
                  disabled={!canManageCatalog}
                  onClick={() => addBlankInRubro(rubro.id)}
                >
                  +
                </button>
              </div>
              {expanded && (
                <div className="stock-rubro-body">
                  <FocusField id={`stock-add-${rubro.id}`}>
                    <label className="search">
                      Filtro en rubro
                      <input
                        value={addQ[rubro.id] || ''}
                        enterKeyHint="search"
                        placeholder="Buscar en este rubro…"
                        onChange={(e) => patchAddQ(rubro.id, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.preventDefault()
                        }}
                      />
                    </label>
                  </FocusField>
                  {items.length === 0 && (
                    <p className="empty">
                      {filterText ? `Nada coincide con «${filterText}».` : 'Sin productos en este rubro.'}
                    </p>
                  )}
                  <ul className="stock-items">
                    {items.map((item) => {
                      const prod = db.products.find((p) => p.id === item.productId)
                      const savedName = stockItemLabel(item, prod?.name)
                      const draft = draftNames[item.id]
                      const editingEmpty = typeof draft === 'string' && !draft.trim() && focusItemId === item.id
                      const displayName = typeof draft === 'string' && (draft.trim() || editingEmpty) ? draft : savedName
                      const hit = !!filterText && nameMatchesQuery(displayName, filterText)
                      const mini = miniQtyFor(item, stockDate)
                      const depot = depotQtyFor(item, stockDate)
                      const commitItemName = (name: string) => {
                        if (nameReadOnly) return
                        const pending = draftTimerRef.current[item.id]
                        if (pending) {
                          window.clearTimeout(pending)
                          delete draftTimerRef.current[item.id]
                        }
                        commitItemLabelToDb(item.id, name)
                      }
                      return (
                        <li key={item.id} className={`stock-item${hit ? ' hit' : ''}`}>
                          {nameReadOnly || focusItemId !== item.id ? (
                            <button
                              type="button"
                              className="stock-name-btn"
                              aria-label="Producto o descripción"
                              disabled={nameReadOnly}
                              onClick={() => {
                                if (nameReadOnly) return
                                setFocusItemId(item.id)
                              }}
                            >
                              <MarqueeName name={displayName || 'Sin nombre'} />
                            </button>
                          ) : (
                            <input
                              className="name-in"
                              value={displayName}
                              placeholder="Nombre"
                              aria-label="Producto o descripción"
                              data-stock-item={item.id}
                              autoFocus
                              onFocus={() => setFocusItemId(item.id)}
                              onChange={(e) => {
                                patchDraftNames(item.id, e.target.value)
                              }}
                              onBlur={(e) => {
                                const name = e.target.value
                                if (!name.trim()) {
                                  const pending = draftTimerRef.current[item.id]
                                  if (pending) {
                                    window.clearTimeout(pending)
                                    delete draftTimerRef.current[item.id]
                                  }
                                  setDraftNames((prev) => {
                                    if (!(item.id in prev)) return prev
                                    const next = { ...prev }
                                    delete next[item.id]
                                    saveStockDraftNames(next)
                                    return next
                                  })
                                  setFocusItemId(null)
                                  return
                                }
                                commitItemName(name)
                                setFocusItemId(null)
                              }}
                              onKeyDown={(e) => {
                                if (e.key !== 'Enter' || e.shiftKey) return
                                e.preventDefault()
                                commitItemName((e.target as HTMLInputElement).value)
                                setFocusItemId(null)
                              }}
                            />
                          )}
                          {isIngest ? (
                            <>
                              <label className="qty-in stock-qty" title="Stock depósito">
                                <span>Hay</span>
                                <input
                                  className="qty-narrow"
                                  inputMode="decimal"
                                  enterKeyHint="done"
                                  readOnly={!canEditDepot}
                                  value={
                                    item.id in depotDraft
                                      ? depotDraft[item.id]
                                      : String(depot || 0)
                                  }
                                  onFocus={() => {
                                    if (canEditDepot) ensureActiveStockDate()
                                    setFocusItemId(item.id)
                                    setDepotDraft((prev) => {
                                      if (item.id in prev) return prev
                                      depotOrigRef.current[item.id] = String(depot || 0)
                                      return { ...prev, [item.id]: String(depot || 0) }
                                    })
                                  }}
                                  onChange={(e) =>
                                    setDepotDraft((prev) => ({ ...prev, [item.id]: e.target.value }))
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault()
                                      commitDepotDraft(item.id)
                                    }
                                  }}
                                  onBlur={() => commitDepotDraft(item.id)}
                                />
                              </label>
                              <label className="qty-in stock-qty">
                                <span>Ingreso</span>
                                <input
                                  className="qty-narrow"
                                  inputMode="decimal"
                                  enterKeyHint="done"
                                  readOnly={!canEditQty}
                                  placeholder="0"
                                  value={ingressDraft[item.id] || ''}
                                  onFocus={() => {
                                    if (canEditQty) ensureActiveStockDate()
                                    setFocusItemId(item.id)
                                  }}
                                  onChange={(e) =>
                                    setIngressDraft((prev) => ({ ...prev, [item.id]: e.target.value }))
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault()
                                      commitIngressDraft(item.id)
                                    }
                                  }}
                                  onBlur={() => commitIngressDraft(item.id)}
                                />
                              </label>
                            </>
                          ) : (
                            <>
                              <label className="qty-in stock-qty" title="Stock depósito">
                                <span>Depósito</span>
                                <input
                                  className="qty-narrow"
                                  inputMode="decimal"
                                  enterKeyHint="done"
                                  readOnly={!canEditDepot}
                                  value={
                                    item.id in depotDraft
                                      ? depotDraft[item.id]
                                      : String(depot || 0)
                                  }
                                  onFocus={() => {
                                    if (canEditDepot) ensureActiveStockDate()
                                    setFocusItemId(item.id)
                                    setDepotDraft((prev) => {
                                      if (item.id in prev) return prev
                                      depotOrigRef.current[item.id] = String(depot || 0)
                                      return { ...prev, [item.id]: String(depot || 0) }
                                    })
                                  }}
                                  onChange={(e) =>
                                    setDepotDraft((prev) => ({ ...prev, [item.id]: e.target.value }))
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault()
                                      commitDepotDraft(item.id)
                                    }
                                  }}
                                  onBlur={() => commitDepotDraft(item.id)}
                                />
                              </label>
                              <span className="qty-in stock-qty stock-qty-view" title="Stock mini">
                                <span>Mini</span>
                                <strong className="qty-narrow">{mini || 0}</strong>
                              </span>
                            </>
                          )}
                          <button
                            type="button"
                            className="icon-x"
                            aria-label="Sacar del stock"
                            disabled={!canManageCatalog}
                            onPointerDown={(e) => {
                              e.preventDefault()
                              if (!canManageCatalog) return
                              const id = item.id
                              if (!id) return
                              const t = draftTimerRef.current[id]
                              if (t) {
                                window.clearTimeout(t)
                                delete draftTimerRef.current[id]
                              }
                              setDraftNames((prev) => {
                                if (!(id in prev)) return prev
                                const next = { ...prev }
                                delete next[id]
                                saveStockDraftNames(next)
                                return next
                              })
                              if (focusItemId === id) setFocusItemId(null)
                              apply({ op: 'remove', col: 'stockItems', id })
                            }}
                          >
                            ×
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      </div>
    </div>
  )
}
