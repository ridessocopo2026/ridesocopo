import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { MapContainer, TileLayer, Marker, useMapEvents, useMap } from 'react-leaflet'
import L from 'leaflet'
import { Navigation, Star, Bike, Car, Truck, Loader2, MapPin, Search, CheckCircle, ChevronDown, Copy, Upload, Check, LogIn, X, XCircle, AlertTriangle, UserPlus, Users } from 'lucide-react'
import { AppLogo } from '@/components/ui/AppLogo'
import { NotificationBell } from '@/components/ui/NotificationBell'
import { SupportButton } from '@/components/ui/SupportButton'
import { PushNotificationCard } from '@/components/ui/PushNotificationCard'
import { CityRequiredModal } from '@/components/ui/CityRequiredModal'
import { supabase } from '@/lib/supabase'
import { getActiveCities } from '@/lib/cities'
import { fmt, fmtBs, usdToBs } from '@/lib/format'
import { distanceExtraUsd, fmtKm } from '@/lib/fare'
import { getExchangeRate, peekExchangeRate } from '@/lib/exchangeRate'
import { PriceBreakdown } from '@/components/ride/PriceBreakdown'
import { uploadImageToStorage } from '@/lib/uploadImage'
import { type CashBills, canSubmitCash } from '@/lib/cash'
import { useRideRealtime, fetchRideById } from '@/lib/rideRealtime'
import { saveGuestDraft, loadGuestDraft, clearGuestDraft } from '@/lib/guestDraft'
import { DestinationPinPicker } from '@/components/ride/DestinationPinPicker'
import { CashPaymentPicker } from '@/components/ride/CashPaymentPicker'
import { isPointInGeoJson, nearestBarrio, distanceMeters } from '@/lib/geo'
import { useAuth } from '@/contexts/AuthContext'
import { ErrorMessage } from '@/components/ui/ErrorMessage'
import type { Banner, FavoritePlace, VehicleCategory, VehicleCategoryType, FareCalculation, Barrio, PaymentMethodConfig, PaymentMethodField, Ride, RouteDistance } from '@/types/database'

const SOCOPO_CENTER: [number, number] = [8.23293, -70.82228]

interface CityInfo {
  id: string
  name: string
  center_lat: number | null
  center_lng: number | null
  polygon?: any
}

const userIcon = L.divIcon({
  className: 'custom-div-icon',
  html: `<div class="w-8 h-8 bg-accent-600 rounded-full border-4 border-white shadow-lg flex items-center justify-center">
    <svg class="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"/>
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"/>
    </svg>
  </div>`,
  iconSize: [32, 32],
  iconAnchor: [16, 32]
})

function MapClickHandler({ onSelect }: { onSelect: (lat: number, lng: number) => void }) {
  useMapEvents({
    click(e) {
      onSelect(e.latlng.lat, e.latlng.lng)
    }
  })
  return null
}

// Controlador para centrar/animar el mapa hacia la ubicación del usuario
function MapCenterController({ target }: { target: { lat: number; lng: number } | null }) {
  const map = useMap()

  useEffect(() => {
    if (target) {
      map.flyTo([target.lat, target.lng], 16, { duration: 1.5 })
    }
  }, [target?.lat, target?.lng])

  return null
}

// Caché de ciudades en localStorage: el selector aparece al instante y el
// invitado no arranca con la lista de sectores en blanco mientras responde
// Supabase. La RPC siempre manda y sobreescribe la caché.
const CITIES_CACHE_KEY = 'rider_cities_cache_v2'

function readCitiesCache(): CityInfo[] {
  try {
    const raw = localStorage.getItem(CITIES_CACHE_KEY)
    if (!raw) return []
    const list = JSON.parse(raw)
    return Array.isArray(list) ? (list as CityInfo[]) : []
  } catch (_) {
    return []
  }
}

function writeCitiesCache(list: CityInfo[]): void {
  try {
    localStorage.setItem(CITIES_CACHE_KEY, JSON.stringify(list))
  } catch (_) {
    // localStorage no disponible
  }
}

// Cache corto de tarifas (evita repetir calculate_fare si el usuario toca varias veces)
const fareCache = new Map<string, { ts: number; data: FareCalculation }>()
const FARE_TTL_MS = 45_000

// Cache de la distancia de ruta (RPC get_route_distance): 1 llamada por
// destino y se reutiliza mientras el usuario prueba vehículos. La red vial
// casi no cambia, por eso el TTL es largo (10 min).
const routeCache = new Map<string, { ts: number; data: RouteDistance }>()
const ROUTE_TTL_MS = 10 * 60_000

export function ClientHome() {
  const [origin, setOrigin] = useState<{ lat: number; lng: number } | null>(null)
  const [inCoverage, setInCoverage] = useState(false)
  const [originAddress, setOriginAddress] = useState('')
  // Referencia escrita de recogida (obligatoria: sirve si falla el GPS/internet)
  const [originReference, setOriginReference] = useState('')
  const [referenciaResaltada, setReferenciaResaltada] = useState(false)
  const referenciaRef = useRef<HTMLInputElement | null>(null)
  const refTouchedRef = useRef(false)
  const [destBarrioId, setDestBarrioId] = useState('')
  const [destAddress, setDestAddress] = useState('')
  const [destPin, setDestPin] = useState<{ lat: number; lng: number } | null>(null)
  const [sheetPin, setSheetPin] = useState<{ lat: number; lng: number } | null>(null)
  const [selectedCategory, setSelectedCategory] = useState<VehicleCategoryType | null>(null)
  const [categories, setCategories] = useState<VehicleCategory[]>([])
  const [barrios, setBarrios] = useState<Barrio[]>([])
  const [barrioExtras, setBarrioExtras] = useState<Record<string, number>>({})
  const [originBarrioExtras, setOriginBarrioExtras] = useState<Record<string, number>>({})
  const [driverCounts, setDriverCounts] = useState<Record<string, number>>({})
  // Conductores OCUPADOS por categoría: permite decir "todos en viaje"
  // en vez del genérico "no hay disponibles"
  const [driverBusy, setDriverBusy] = useState<Record<string, number>>({})
  const [cities, setCities] = useState<CityInfo[]>(readCitiesCache)
  const [citiesError, setCitiesError] = useState('')
  // Ciudad recordada: si ya hay una sola (aunque venga de la caché) se elige
  // sola y, si había una guardada, se cargan sus sectores sin esperar a la RPC.
  // La RPC siempre manda: si esa ciudad ya no está activa, se limpia.
  const [selectedCityId, setSelectedCityId] = useState(() => {
    const cached = readCitiesCache()
    if (cached.length === 1) return cached[0].id
    try {
      return localStorage.getItem('rider_city') || ''
    } catch (_) {
      return ''
    }
  })
  const [favorites, setFavorites] = useState<FavoritePlace[]>([])
  const [banners, setBanners] = useState<Banner[]>([])
  const [fare, setFare] = useState<FareCalculation | null>(null)
  // Distancia de la ruta (km) para el estimado por vehículo (migración 146).
  // routeSource = 'route' solo cuando hay red vial (es cuando se cobra extra).
  const [routeKm, setRouteKm] = useState<number | null>(null)
  const [routeSource, setRouteSource] = useState<RouteDistance['source'] | null>(null)
  const [couponCode, setCouponCode] = useState('')
  const [hasActiveCoupons, setHasActiveCoupons] = useState(false)
  const [couponFeedback, setCouponFeedback] = useState<{ ok: boolean; message: string } | null>(null)
  const [exchangeRate, setExchangeRate] = useState(() => peekExchangeRate())
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodConfig[]>([])
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState('')
  const [methodFields, setMethodFields] = useState<Record<string, PaymentMethodField[]>>({})
  // Billetes con los que pagará el pasajero cuando elige Efectivo (migración 110)
  const [cashBills, setCashBills] = useState<CashBills | null>(null)
  const [proofFile, setProofFile] = useState<File | null>(null)
  const [copiedField, setCopiedField] = useState('')
  const [error, setError] = useState('')
  const [walletBalance, setWalletBalance] = useState<number | null>(null)
  // Bloqueo por deuda: el cliente debe recargar antes de pedir otro viaje
  const [showDebtBlock, setShowDebtBlock] = useState(false)
  const [debtAmount, setDebtAmount] = useState(0)
  const [loading, setLoading] = useState(false)
  const [gpsLoading, setGpsLoading] = useState(false)
  const [pulseUbicacion, setPulseUbicacion] = useState(false)
  const [showFareSheet, setShowFareSheet] = useState(false)
  const [showLoginPrompt, setShowLoginPrompt] = useState(false)
  // Estado del bottom sheet de destino (una sola interacción)
  const [showDestSheet, setShowDestSheet] = useState(false)
  const [sheetBarrioId, setSheetBarrioId] = useState('')
  const [sheetAddress, setSheetAddress] = useState('')
  const [destSearch, setDestSearch] = useState('')
  // Carga de sectores del panel de destino (para no mostrar una lista vacía sin explicación)
  const [loadingBarrios, setLoadingBarrios] = useState(false)
  const [barriosError, setBarriosError] = useState('')
  // Carrusel de banners: índice actual + pausa al interactuar
  const [bannerIndex, setBannerIndex] = useState(0)
  const [bannerPaused, setBannerPaused] = useState(false)
  const touchStartX = useRef<number | null>(null)
  // Ref para auto-focus de la dirección exacta al seleccionar un barrio
  const destAddressRef = useRef<HTMLTextAreaElement>(null)
  // Caché de sectores por ciudad: al reabrir el panel no se repite la consulta
  const barriosCache = useRef<Record<string, Barrio[]>>({})
  // Última petición de categorías (evita que una respuesta vieja pise la nueva)
  const categoriesReqRef = useRef(0)
  // El borrador del invitado se restaura UNA sola vez (al volver del login)
  const draftRestored = useRef(false)
  const { user } = useAuth()
  const navigate = useNavigate()
  // Viaje en curso: aviso en el inicio + bloqueo de nueva solicitud
  const [activeRide, setActiveRide] = useState<Ride | null>(null)

  // Auto-focus en la dirección exacta al seleccionar un barrio/sector
  useEffect(() => {
    if (sheetBarrioId) {
      const t = setTimeout(() => destAddressRef.current?.focus(), 50)
      return () => clearTimeout(t)
    }
  }, [sheetBarrioId])

  // Catálogo público (no depende de la sesión): una sola vez al montar.
  // OJO: las categorías NO se cargan aquí; las carga el efecto de ciudad
  // (abajo), que también corre al montar. Antes se pedían dos veces (una
  // sin ciudad, leyendo vehicle_categories sin la config de distancia) y la
  // respuesta más lenta pisaba a la otra: el estimado se quedaba sin el
  // extra por recorrido.
  useEffect(() => {
    loadBanners()
    loadPaymentMethods()
    loadCoupons()
    loadExchangeRate()
  }, [])

  // Los banners dependen de la ciudad: se recargan al cambiarla o al iniciar sesion.
  useEffect(() => {
    loadBanners()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCityId, user?.zone_id])

  // Ciudad y favoritos SÍ dependen del usuario: se recargan al iniciar o cerrar
  // sesión (clave al volver del login con ?redirect=/cliente, porque el
  // componente no se desmonta al pasar por /login).
  useEffect(() => {
    loadCities()
    loadFavorites()
  }, [user?.id])

  // Al elegir ciudad: cargar sus barrios y limpiar el destino previo
  useEffect(() => {
    void loadCategories(selectedCityId || null)
    if (selectedCityId) {
      loadBarrios(selectedCityId)
      setDestBarrioId('')
      setDestAddress('')
      setDestPin(null)
      setSheetPin(null)
    } else {
      // Sin ciudad no hay sectores que mostrar (evita la lista de otra ciudad)
      setBarrios([])
    }
  }, [selectedCityId])

  // Volver del login/registro: recuperar lo que el invitado ya había elegido
  useEffect(() => {
    if (draftRestored.current || !user) return
    const draft = loadGuestDraft()
    if (!draft) {
      draftRestored.current = true
      return
    }
    // 1) Primero la ciudad, para que se carguen sus sectores
    if (draft.cityId && draft.cityId !== selectedCityId) {
      setSelectedCityId(draft.cityId)
      return // el resto se aplica en cuanto la ciudad esté activa
    }
    if (!selectedCityId) return
    // 2) Destino, tipo de vehículo y ubicación de recogida
    draftRestored.current = true
    clearGuestDraft()
    if (draft.destBarrioId && draft.destAddress) {
      setDestBarrioId(draft.destBarrioId)
      setDestAddress(draft.destAddress)
      if (draft.destPin) setDestPin(draft.destPin)
    }
    if (draft.category) setSelectedCategory(draft.category)
    if (draft.origin) {
      setOrigin(draft.origin)
      if (draft.originAddress) setOriginAddress(draft.originAddress)
      void detectCityAndCoverage(draft.origin.lat, draft.origin.lng).then((res) => {
        if (res) setInCoverage(res.found)
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, selectedCityId])

  // ── Viaje en curso / confirmación pendiente: aviso en el inicio + bloqueo ──
  const needsConfirm = (r: Ride) =>
    r.status === 'completada' && r.completed_by === r.driver_id && !r.client_confirmed_at

  const loadActiveRide = async () => {
    if (!user) {
      setActiveRide(null)
      return
    }

    // 1) Viaje en curso (buscando/aceptada/en_ruta/incidente) vía RPC
    const { data: active } = await supabase.rpc('get_client_active_ride')
    if (active && active.length > 0) {
      setActiveRide(active[0] as Ride)
      return
    }

    // 2) Viaje completado por el conductor SIN confirmar → confirmar desde el inicio
    const { data: pending } = await supabase
      .from('rides')
      .select('id, status, destination_barrio_name, destination_address, final_fare_usd, completed_by, driver_id, client_confirmed_at')
      .eq('client_id', user.id)
      .eq('status', 'completada')
      .is('client_confirmed_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
    const pendingRide = pending && pending.length > 0 ? (pending[0] as Ride) : null
    setActiveRide(pendingRide && needsConfirm(pendingRide) ? pendingRide : null)
  }

  useEffect(() => {
    loadActiveRide()
  }, [user?.id])

  // Cargar el saldo de la billetera del cliente (para avisar de saldo insuficiente antes de fallar)
  const loadWalletBalance = async (): Promise<number | null> => {
    if (!user) {
      setWalletBalance(null)
      return null
    }
    const { data, error } = await supabase
      .from('wallets')
      .select('balance_usd')
      .eq('user_id', user.id)
      .single()
    if (!error && data) {
      const value = Number(data.balance_usd)
      setWalletBalance(value)
      return value
    }
    return null
  }

  // Aviso de error SIEMPRE visible: scroll suave hasta el banner cuando no hay sheet abierto
  useEffect(() => {
    if (error && !showFareSheet && !showDestSheet) {
      const t = setTimeout(() => {
        document.getElementById('home-error-banner')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 100)
      return () => clearTimeout(t)
    }
  }, [error, showFareSheet, showDestSheet])

  // Mantener el aviso al día en tiempo real:
  // aceptada → en_ruta se actualiza en vivo; si el conductor completa y falta
  // confirmación → tarjeta de confirmación; cancelada/confirmada → vuelve el formulario.
  useRideRealtime(
    activeRide?.id,
    (newRide) => {
      const r = newRide as Ride
      if (r.status === 'cancelada' || (r.status === 'completada' && r.client_confirmed_at)) {
        setActiveRide(null)
      } else {
        setActiveRide(r)
      }
    },
    async () => (activeRide?.id ? fetchRideById(activeRide.id) : null)
  )

  // Confirmar el viaje completado por el conductor (directo desde el inicio)
  const handleConfirmCompletion = async () => {
    if (!activeRide) return
    setError('')
    setLoading(true)
    try {
      const { error } = await supabase.rpc('confirm_ride_completion', {
        p_ride_id: activeRide.id
      })
      if (error) throw error
      setActiveRide(null) // viaje confirmado → vuelve el formulario
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  // Auto-rotación del carrusel de banners (un banner a la vez, pausa al interactuar)
  useEffect(() => {
    if (banners.length <= 1 || bannerPaused) return
    const timer = window.setInterval(() => {
      setBannerIndex((i) => (i + 1) % banners.length)
    }, 4500)
    return () => window.clearInterval(timer)
  }, [banners.length, bannerPaused])

  // Si se eliminan banners, mantener el índice válido
  useEffect(() => {
    if (banners.length > 0 && bannerIndex >= banners.length) {
      setBannerIndex(0)
    }
  }, [banners.length, bannerIndex])

  const loadCoupons = async () => {
    const { data } = await supabase
      .from('coupons')
      .select('id')
      .eq('is_active', true)
      .limit(1)
    setHasActiveCoupons(!!(data && data.length > 0))
  }

  // Tasa con cache compartido (10 min): evita pedirla en cada pantalla
  const loadExchangeRate = async () => {
    const rate = await getExchangeRate()
    if (rate > 0) setExchangeRate(rate)
  }

  const loadCategories = async (zoneId?: string | null) => {
    // Solo la última petición puede escribir el estado: si se dispara otra
    // (p. ej. al cambiar de ciudad) se descarta la respuesta vieja.
    const reqId = ++categoriesReqRef.current

    // Precio base, km incluidos y $/km de la ciudad (RPC). Si no hay ciudad
    // o la RPC falla, se usa la tabla global (sin config de distancia).
    if (zoneId) {
      const { data, error } = await supabase.rpc('get_city_categories', { p_zone_id: zoneId })
      if (reqId !== categoriesReqRef.current) return
      if (!error && data) {
        setCategories(data as VehicleCategory[])
        return
      }
    }
    const { data, error } = await supabase
      .from('vehicle_categories')
      .select('*')
      .eq('is_active', true)
      .order('base_fare_usd')

    if (reqId === categoriesReqRef.current && !error && data) {
      setCategories(data as VehicleCategory[])
    }
  }

  const loadBarrios = async (zoneId: string, force = false) => {
    // Caché por ciudad: reabrir el panel no repite la consulta
    if (!force && barriosCache.current[zoneId]) {
      setBarrios(barriosCache.current[zoneId])
      setBarriosError('')
      return
    }

    setLoadingBarrios(true)
    setBarriosError('')

    const { data, error } = await supabase
      .from('barrios')
      .select('*')
      .eq('is_active', true)
      .eq('zone_id', zoneId)
      .order('name')

    if (error) {
      // Nunca dejar la lista muda: el panel mostrará el aviso y el botón Reintentar
      setBarrios([])
      setBarriosError('No pudimos cargar los sectores. Revisa tu conexión e inténtalo de nuevo.')
    } else {
      const list = (data as Barrio[]) || []
      barriosCache.current[zoneId] = list
      setBarrios(list)
    }

    setLoadingBarrios(false)
  }

  // Barrio/sector de ORIGEN: el más cercano al pin de recogida
  const originBarrio = origin ? nearestBarrio(origin, barrios)?.barrio : undefined

  // Recargos efectivos (barrio × categoría) del destino elegido, desde la vista
  useEffect(() => {
    setBarrioExtras({})
    if (!destBarrioId) return
    let cancelled = false
    supabase
      .from('v_barrio_surcharges')
      .select('category, surcharge_usd')
      .eq('barrio_id', destBarrioId)
      .then(({ data, error }) => {
        if (cancelled || error || !data) return
        const map: Record<string, number> = {}
        ;(data as Array<{ category: string; surcharge_usd: number }>).forEach((r) => {
          map[r.category] = Number(r.surcharge_usd)
        })
        setBarrioExtras(map)
      })
    return () => {
      cancelled = true
    }
  }, [destBarrioId])

  // Recargos efectivos (barrio × categoría) del ORIGEN
  useEffect(() => {
    setOriginBarrioExtras({})
    if (!originBarrio?.id) return
    let cancelled = false
    supabase
      .from('v_barrio_surcharges')
      .select('category, surcharge_usd')
      .eq('barrio_id', originBarrio.id)
      .then(({ data, error }) => {
        if (cancelled || error || !data) return
        const map: Record<string, number> = {}
        ;(data as Array<{ category: string; surcharge_usd: number }>).forEach((r) => {
          map[r.category] = Number(r.surcharge_usd)
        })
        setOriginBarrioExtras(map)
      })
    return () => {
      cancelled = true
    }
  }, [originBarrio?.id])

  // Si el cliente ajusta el pin del destino, la tarifa anterior deja de ser válida.
  useEffect(() => {
    setFare(null)
    setShowFareSheet(false)
  }, [destPin?.lat, destPin?.lng])

  const loadCities = async (retry = true) => {
    const { data, error } = await getActiveCities()

    if (error) {
      // Un fallo puntual de red no debe dejar al invitado sin zonas
      if (retry) return loadCities(false)
      setCitiesError('No pudimos cargar las zonas disponibles. Revisa tu conexión e inténtalo de nuevo.')
      return
    }

    setCitiesError('')
    const list = (data as CityInfo[]) || []
    setCities(list)
    writeCitiesCache(list)

    const saved = localStorage.getItem('rider_city') || ''
    let initial = ''
    if (list.length === 1) {
      // Una sola ciudad activa → se elige sola
      initial = list[0].id
    } else if (saved && list.some((c) => c.id === saved)) {
      initial = saved
    } else if (user?.zone_id && list.some((c) => c.id === user.zone_id)) {
      initial = user.zone_id
    } else if (selectedCityId && !list.some((c) => c.id === selectedCityId)) {
      // La ciudad en uso ya no está activa → limpiar para que elija otra
      setSelectedCityId('')
    }

    if (initial) setSelectedCityId(initial)
  }

  const handleSelectCity = (id: string) => {
    setSelectedCityId(id)
    localStorage.setItem('rider_city', id)
    // Al cambiar de ciudad se reinicia el origen para forzar la nueva ubicación
    setOrigin(null)
    setOriginAddress('')
    setInCoverage(false)
    setDestPin(null)
    setSheetPin(null)
  }

  // Ir a iniciar sesión o registrarse guardando antes lo que el invitado ya
  // eligió (ciudad, destino, vehículo y ubicación) para restaurarlo al volver.
  const goToAuth = (path: string) => {
    if (!user) {
      saveGuestDraft({
        cityId: selectedCityId,
        destBarrioId,
        destAddress,
        destPin,
        category: selectedCategory,
        origin,
        originAddress
      })
    }
    navigate(path)
  }

  const loadFavorites = async () => {
    if (!user) return
    const { data, error } = await supabase
      .from('favorite_places')
      .select('id, name, address, lat, lng')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(5)

    if (!error && data) {
      setFavorites(data as FavoritePlace[])
    }
  }

  // ── Referencia de recogida ──────────────────────────────────
  // Obligatoria al pedir: es lo que tiene el conductor si falla el GPS.
  // Se autocompleta SOLO si el pin está cerca de un lugar guardado (≤120 m)
  // o de la última referencia usada en ese mismo punto (≤100 m).
  const REF_MEMORIA_KEY = 'rider_origen_ref_v1'

  const enfocarReferencia = () => {
    referenciaRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setTimeout(() => referenciaRef.current?.focus(), 250)
  }

  // Boton "Listo": cierra el teclado y sigue el flujo (destino o vehiculos)
  const continuarConReferencia = () => {
    if (originReference.trim().length < 4) {
      setError('Escribe la referencia de tu dirección (ej: casa verde, portón negro, frente a la farmacia).')
      setReferenciaResaltada(true)
      enfocarReferencia()
      setTimeout(() => setReferenciaResaltada(false), 2500)
      return
    }

    setError('')
    referenciaRef.current?.blur()

    // Sin destino no se puede elegir vehiculo: se le lleva al destino
    if (!destBarrioId || !destAddress) {
      document.getElementById('ingresar-destino-btn')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }

    document.getElementById('vehicles-select')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const guardarMemoriaReferencia = () => {
    if (!origin) return
    try {
      localStorage.setItem(REF_MEMORIA_KEY, JSON.stringify({
        lat: origin.lat,
        lng: origin.lng,
        reference: originReference.trim()
      }))
    } catch { /* sin storage */ }
  }

  useEffect(() => {
    if (!origin) return
    if (refTouchedRef.current) return

    const cercano = favorites.find((f) => {
      if (!f.lat || !f.lng) return false
      return distanceMeters(origin, { lat: Number(f.lat), lng: Number(f.lng) }) <= 120
    })

    if (cercano) {
      setOriginReference(cercano.name)
      return
    }

    try {
      const raw = localStorage.getItem(REF_MEMORIA_KEY)
      if (raw) {
        const memoria = JSON.parse(raw) as { lat: number; lng: number; reference?: string }
        if (memoria?.reference && distanceMeters(origin, { lat: memoria.lat, lng: memoria.lng }) <= 100) {
          setOriginReference(memoria.reference)
          return
        }
      }
    } catch { /* sin storage */ }

    // Está en otro sitio: no arrastramos la referencia anterior
    setOriginReference('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin, favorites])

  const loadPaymentMethods = async () => {
    const { data, error } = await supabase.rpc('get_active_payment_methods')
    if (!error && data) {
      const methods = data as PaymentMethodConfig[]
      setPaymentMethods(methods)
      if (methods.length > 0) {
        setSelectedPaymentMethod(methods[0].name)
        loadFieldsForAll(methods)
      }
    }
  }

  const loadFieldsForAll = async (methods: PaymentMethodConfig[]) => {
    const map: Record<string, PaymentMethodField[]> = {}
    for (const m of methods) {
      const { data: fields } = await supabase
        .from('payment_method_fields')
        .select('*')
        .eq('payment_method_id', m.id)
      if (fields) {
        map[m.id] = fields as PaymentMethodField[]
      }
    }
    setMethodFields(map)
  }

  const handleCopyField = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedField(value)
      setTimeout(() => setCopiedField(''), 2000)
    } catch {
      // Fallback
      const el = document.createElement('textarea')
      el.value = value
      document.body.appendChild(el)
      el.select()
      document.execCommand('copy')
      document.body.removeChild(el)
      setCopiedField(value)
      setTimeout(() => setCopiedField(''), 2000)
    }
  }

  const loadBanners = async () => {
    // Banners por ciudad: ciudad en uso + globales (zone_id null).
    const city = selectedCityId || user?.zone_id || null
    let query = supabase
      .from('banners')
      .select('id, image_url, title, subtitle')
      .eq('is_active', true)
      .order('sort_order')
    query = city ? query.or(`zone_id.eq.${city},zone_id.is.null`) : query.is('zone_id', null)

    const { data, error } = await query
    if (!error && data) {
      setBanners(data as Banner[])
    }
  }

  // Ciudad + cobertura en UNA sola llamada pública (find_city).
  // Devuelve null si la RPC falla: en ese caso NO se bloquea al pasajero
  // (antes un error de red lo dejaba "dentro" o "fuera" según el mensaje).
  const detectCityAndCoverage = async (
    lat: number,
    lng: number
  ): Promise<{ found: boolean; id?: string } | null> => {
    // Primero con los polígonos ya cargados: sin llamadas a Supabase.
    const withPolygon = cities.filter((c) => c.polygon)
    if (withPolygon.length > 0 && withPolygon.length === cities.length) {
      const local = withPolygon.find((c) => isPointInGeoJson(lat, lng, c.polygon))
      return local ? { found: true, id: local.id } : { found: false }
    }

    // Respaldo: si aún no cargaron las ciudades, una sola RPC.
    try {
      const { data, error } = await supabase.rpc('find_city', { p_lat: lat, p_lng: lng })
      if (error || !data) return null
      const res = data as { found?: boolean; id?: string }
      return { found: res.found !== false, id: res.id }
    } catch {
      return null
    }
  }

  const getCurrentLocation = () => {
    if (!navigator.geolocation) {
      setError('Tu dispositivo no soporta geolocalización')
      return
    }

    setGpsLoading(true)
    setError('')

    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude, longitude } = position.coords
        setOrigin({ lat: latitude, lng: longitude })
        setGpsLoading(false)

        // Ciudad + cobertura en una sola llamada pública (find_city):
        // además selecciona la ciudad, lo que carga sus sectores
        const detected = await detectCityAndCoverage(latitude, longitude)
        if (detected?.found && detected.id) {
          setSelectedCityId(detected.id)
          localStorage.setItem('rider_city', detected.id)
        }

        const address = await reverseGeocode(latitude, longitude)
        setOriginAddress(address)

        if (!detected) {
          // No pudimos verificar (red): no asumimos que está dentro.
          setInCoverage(false)
          setError('No pudimos verificar el área de cobertura. Reintenta tu ubicación.')
        } else {
          setInCoverage(detected.found)
          if (!detected.found) {
            setError('Tu ubicación está fuera del área de cobertura de la app. No puedes solicitar un viaje.')
          } else {
            setError('')
            // Siguiente paso lógico: la referencia de recogida (con foco)
            setTimeout(() => {
              referenciaRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              referenciaRef.current?.focus()
            }, 350)
          }
        }
      },
      () => {
        setError('No se pudo obtener tu ubicación. Activa el GPS y permite el acceso a tu ubicación.')
        setGpsLoading(false)
      },
      { enableHighAccuracy: true, timeout: 15000 }
    )
  }

  const reverseGeocode = async (lat: number, lng: number): Promise<string> => {
    try {
      const response = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&accept-language=es`
      )
      const data = await response.json()
      const parts = data.display_name?.split(',')
      if (parts && parts.length > 1) {
        return `${parts[0]}, ${parts[1]}`.trim()
      }
      return data.display_name || 'Ubicación actual'
    } catch {
      return 'Ubicación actual'
    }
  }

  const handleSelectDestOnMap = async (lat: number, lng: number) => {
    if (!destBarrioId) {
      setError('Primero selecciona el sitio de llegada')
      return
    }

    const address = await reverseGeocode(lat, lng)
    setDestAddress(address)
  }

  /**
   * Aplica un lugar guardado dentro de la hoja de destino: rellena sector,
   * direccion y pin, y lleva al boton Confirmar (no pide el viaje de golpe).
   */
  const applyFavoriteToSheet = async (fav: FavoritePlace) => {
    setSheetAddress(fav.address || fav.name)
    setSheetPin({ lat: Number(fav.lat), lng: Number(fav.lng) })
    try {
      const { data, error } = await supabase.rpc('get_nearest_barrio', { p_lat: fav.lat, p_lng: fav.lng })
      if (!error && data?.found) setSheetBarrioId(data.id)
    } catch {
      // Si falla, el usuario puede elegir el sector a mano
    }
    setTimeout(() => {
      document.getElementById('confirm-destino-btn')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 300)
  }

  const handleSelectFavorite = async (fav: FavoritePlace) => {
    setDestAddress(fav.address || fav.name)
    try {
      const { data, error } = await supabase.rpc('get_nearest_barrio', {
        p_lat: fav.lat,
        p_lng: fav.lng
      })

      if (!error && data?.found) {
        setDestBarrioId(data.id)
      }
    } catch {
      // Usuario selecciona manualmente
    }
  }

  const isDestinationOutsideCoverage = (barrio: Barrio): boolean => {
    const poly = cities.find((c) => c.id === selectedCityId)?.polygon
    if (!poly) return false
    return destPin
      ? !isPointInGeoJson(destPin.lat, destPin.lng, poly)
      : !isPointInGeoJson(Number(barrio.lat), Number(barrio.lng), poly)
  }

  const handleCalculateFare = async () => {
    if (!origin) {
      setError('Primero debes usar tu ubicación actual con GPS')
      return
    }

    if (!inCoverage) {
      setError('Tu ubicación está fuera del área de cobertura de Socopó')
      return
    }

    if (!destBarrioId) {
      setError('Selecciona el sitio de llegada')
      return
    }

    if (!destAddress) {
      setError('Escribe la dirección de destino')
      return
    }

    if (!selectedCategory) {
      setError('Selecciona el tipo de vehículo')
      return
    }

    if (driverCounts[selectedCategory] === 0) {
      const label = categories.find((c) => c.name === selectedCategory)?.display_name || 'ese vehículo'
      setError(mensajeSinDisponibles(selectedCategory, label))
      return
    }

    // Requiere autenticación ANTES de mostrar tarifa y métodos de pago
    if (!user) {
      setShowLoginPrompt(true)
      return
    }

    // 🚫 Si debe dinero, no puede pedir más viajes hasta recargar
    const balance = await loadWalletBalance()
    if (balance !== null && balance < 0) {
      setDebtAmount(Math.abs(balance))
      setShowDebtBlock(true)
      return
    }

    setError('')
    setLoading(true)

    try {
      // Al conductor le llega la referencia escrita + la dirección aproximada
      const originAddressFinal = originAddress
        ? `${originReference.trim()} — ${originAddress}`
        : originReference.trim()

      const barrio = barrios.find((b) => b.id === destBarrioId)
      if (!barrio?.lat || !barrio?.lng) {
        throw new Error('El sitio seleccionado no tiene ubicación configurada')
      }

      if (isDestinationOutsideCoverage(barrio)) {
        setError(`El destino está fuera del área de cobertura de ${cities.find((c) => c.id === selectedCityId)?.name || 'la ciudad'}.`)
        return
      }

      const destPoint = destPin ?? { lat: Number(barrio.lat), lng: Number(barrio.lng) }

      const applyFare = (res: FareCalculation) => {
        setFare(res)
        if (couponCode.trim()) {
          setCouponFeedback(
            res.coupon_id && res.discount > 0
              ? { ok: true, message: `Cupón ${res.coupon_code} aplicado: ahorras ${fmt(res.discount)}` }
              : { ok: false, message: res.coupon_message || 'Ese cupón no existe o no está disponible' }
          )
        }
        setShowFareSheet(true)
        // El saldo ya se cargó (y se validó la deuda) al abrir la hoja
      }

      // Cache corto por origen/destino/categoria/cupon
      const cacheKey = [
        origin.lat.toFixed(5), origin.lng.toFixed(5),
        destPoint.lat.toFixed(5), destPoint.lng.toFixed(5),
        selectedCategory,
        (couponCode || '').trim().toUpperCase()
      ].join('|')
      const cachedFare = fareCache.get(cacheKey)
      if (cachedFare && Date.now() - cachedFare.ts < FARE_TTL_MS) {
        applyFare(cachedFare.data)
        return
      }

      const { data, error } = await supabase.rpc('calculate_fare', {
        p_origin_lat: origin.lat,
        p_origin_lng: origin.lng,
        p_dest_lat: destPoint.lat,
        p_dest_lng: destPoint.lng,
        p_category: selectedCategory,
        p_coupon_code: couponCode || null
      })

      if (error) throw error

      const res = data as FareCalculation
      if (fareCache.size > 50) fareCache.clear()
      fareCache.set(cacheKey, { ts: Date.now(), data: res })
      applyFare(res)
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  const getSelectedMethod = () => {
    return paymentMethods.find((m) => m.name === selectedPaymentMethod)
  }

  const getSelectedMethodFields = () => {
    const method = getSelectedMethod()
    return method ? (methodFields[method.id] || []) : []
  }

  const handleRequestRide = async () => {
    if (!origin || !destBarrioId || !selectedCategory || !selectedPaymentMethod) return
    if (!user) return // Ya se valida en handleCalculateFare

    // Referencia obligatoria: es lo que guía al conductor si falla el GPS
    if (originReference.trim().length < 4) {
      setError('Escribe la referencia de tu dirección (ej: casa verde, portón negro, frente a la farmacia). Sirve para que el conductor te encuentre si falla el GPS.')
      setReferenciaResaltada(true)
      enfocarReferencia()
      setTimeout(() => setReferenciaResaltada(false), 2500)
      return
    }

    // 🚫 Segunda barrera: si debe dinero no se crea el viaje (el servidor también lo bloquea)
    if (walletBalance !== null && walletBalance < 0) {
      setDebtAmount(Math.abs(walletBalance))
      setShowDebtBlock(true)
      return
    }

    if (driverCounts[selectedCategory] === 0) {
      const label = categories.find((c) => c.name === selectedCategory)?.display_name || 'ese vehículo'
      setError(mensajeSinDisponibles(selectedCategory, label))
      return
    }

    // Efectivo: el conductor debe saber con cuánto paga el pasajero antes de aceptar
    if (selectedPaymentMethod === 'Efectivo' && !canSubmitCash(cashBills, fare?.final_fare ?? 0)) {
      setError('Elige los billetes con los que vas a pagar o marca "Pago exacto".')
      return
    }

    setError('')
    setLoading(true)

    try {
      // Al conductor le llega la referencia escrita + la dirección aproximada
      const originAddressFinal = originAddress
        ? `${originReference.trim()} — ${originAddress}`
        : originReference.trim()

      const barrio = barrios.find((b) => b.id === destBarrioId)
      if (!barrio?.lat || !barrio?.lng) {
        throw new Error('El sitio seleccionado no tiene ubicación configurada')
      }

      if (isDestinationOutsideCoverage(barrio)) {
        setError(`El destino está fuera del área de cobertura de ${cities.find((c) => c.id === selectedCityId)?.name || 'la ciudad'}.`)
        return
      }

      const destPoint = destPin ?? { lat: Number(barrio.lat), lng: Number(barrio.lng) }

      const method = getSelectedMethod()
      const requiresProof = method?.proof_required

      // Si el método requiere comprobante, subir el archivo y usar RPC con proof
      if (requiresProof) {
        if (!proofFile) {
          throw new Error('Debes subir el comprobante del pago')
        }
        // Comprimir antes de subir (≈4 MB → ≈200 KB) al bucket payments
        const uploadData = await uploadImageToStorage(
          'payments',
          `${user.id}/proofs/${Date.now()}-${proofFile.name}`,
          proofFile,
          'proof'
        )

        // Guardar la ruta del archivo (el bucket es privado; se resuelve con URL firmada al visualizar)
        const publicUrl = uploadData.path

        const { data, error } = await supabase.rpc('request_ride_with_proof', {
          p_origin_lat: origin.lat,
          p_origin_lng: origin.lng,
          p_origin_address: originAddressFinal,
          p_dest_lat: destPoint.lat,
          p_dest_lng: destPoint.lng,
          p_dest_address: destAddress,
          p_category: selectedCategory,
          p_payment_method: selectedPaymentMethod,
          p_proof_url: publicUrl,
          p_coupon_code: couponCode || null
        })
        if (error) throw error
        guardarMemoriaReferencia()
      navigate(`/cliente/viaje/${data}`)
      } else {
        // Método efectivo u otro sin comprobante
        const { data, error } = await supabase.rpc('request_ride', {
          p_origin_lat: origin.lat,
          p_origin_lng: origin.lng,
          p_origin_address: originAddressFinal,
          p_dest_lat: destPoint.lat,
          p_dest_lng: destPoint.lng,
          p_dest_address: destAddress,
          p_category: selectedCategory,
          p_payment_method: selectedPaymentMethod,
          p_coupon_code: couponCode || null,
          // Solo viaja cuando paga en efectivo ({"b":{...}} o {"x":true})
          p_cash_bills: selectedPaymentMethod === 'Efectivo' ? cashBills : null
        })
        if (error) throw error
        guardarMemoriaReferencia()
      navigate(`/cliente/viaje/${data}`)
      }
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  const categoryIcons = {
    moto: <Bike className="w-6 h-6" />,
    carro: <Car className="w-6 h-6" />,
    camioneta: <Truck className="w-6 h-6" />
  }

  const selectedCity = cities.find((c) => c.id === selectedCityId) || null
  const cityCenter: { lat: number; lng: number } | null =
    selectedCity && selectedCity.center_lat != null && selectedCity.center_lng != null
      ? { lat: selectedCity.center_lat, lng: selectedCity.center_lng }
      : null
  const cityCenterTuple: [number, number] | null = cityCenter ? [cityCenter.lat, cityCenter.lng] : null

  // Recargo histórico del barrio (misma regla de fallback que la vista del backend)
  const legacyBarrioSurcharge = (barrio: Barrio, cat: VehicleCategoryType): number => {
    switch (cat) {
      case 'moto': return barrio.surcharge_moto_usd ?? barrio.surcharge_usd ?? 0
      case 'carro': return barrio.surcharge_carro_usd ?? barrio.surcharge_usd ?? 0
      case 'camioneta': return barrio.surcharge_camioneta_usd ?? barrio.surcharge_usd ?? 0
      default: return barrio.surcharge_usd ?? 0
    }
  }

  // Recargo efectivo del barrio para el vehículo seleccionado.
  // La vista v_barrio_surcharges se carga al elegir el destino; el
  // fallback histórico evita parpadeos mientras llega la respuesta.
  const getBarrioSurcharge = (barrio: Barrio): number => {
    if (!barrio) return 0
    if (!selectedCategory) return barrio.surcharge_usd || 0
    const eff = barrioExtras[selectedCategory]
    return eff !== undefined ? eff : legacyBarrioSurcharge(barrio, selectedCategory)
  }

  // Extra de un barrio para una categoría específica (para las tarjetas de vehículos)
  const getExtraForCategory = (barrio: Barrio | undefined, cat: VehicleCategoryType): number => {
    if (!barrio) return 0
    const eff = barrioExtras[cat]
    return eff !== undefined ? eff : legacyBarrioSurcharge(barrio, cat)
  }

  // Extra del sector de ORIGEN para una categoría
  const getOriginExtraForCategory = (cat: VehicleCategoryType): number => {
    if (!originBarrio) return 0
    const eff = originBarrioExtras[cat]
    return eff !== undefined ? eff : legacyBarrioSurcharge(originBarrio, cat)
  }

  // Extra por distancia para una categoría (migración 144).
  // Solo se cobra con ruta real: sin red vial el servidor no cobra extra,
  // así que aquí tampoco se muestra.
  const getDistanceExtraForCategory = (cat: VehicleCategory): number => {
    if (routeSource !== 'route') return 0
    return distanceExtraUsd(routeKm, cat.included_km, cat.price_per_km_usd)
  }

  // Total estimado (tarifa base + extra del barrio + extra por distancia)
  // para validar el cupón en vivo igual que el servidor
  const estimateTotalForCoupon = (): number => {
    const cat = categories.find((c) => c.name === selectedCategory)
    const barrio = barrios.find((b) => b.id === destBarrioId)
    if (!cat || !barrio) return 0
    return (
      cat.base_fare_usd +
      getOriginExtraForCategory(cat.name) +
      getExtraForCategory(barrio, cat.name) +
      getDistanceExtraForCategory(cat)
    )
  }

  // Validación del cupón en vivo (con retardo) mientras el cliente escribe
  useEffect(() => {
    const code = couponCode.trim()
    if (!code) {
      setCouponFeedback(null)
      return
    }
    if (!user) {
      setCouponFeedback({ ok: false, message: 'Inicia sesión para usar cupones' })
      return
    }
    const total = estimateTotalForCoupon()
    if (total <= 0) {
      setCouponFeedback(null)
      return
    }
    const t = setTimeout(async () => {
      const { data, error } = await supabase.rpc('validate_coupon', { p_code: code, p_total: total })
      if (error || !data) return
      const res = data as { valid: boolean; message?: string; discount?: number; code?: string }
      setCouponFeedback(
        res.valid
          ? { ok: true, message: res.message || `Cupón ${code} aplicado` }
          : { ok: false, message: res.message || 'El cupón no es válido' }
      )
    }, 500)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [couponCode, user?.id, destBarrioId, selectedCategory, barrioExtras, originBarrioExtras, originBarrio?.id, routeKm, routeSource])

  // Punto de destino efectivo para la distancia: el pin exacto si existe, si
  // no el punto de referencia del barrio (misma regla que calculate_fare).
  const routeDestPoint = destPin ?? (() => {
    const b = barrios.find((x) => x.id === destBarrioId)
    return b?.lat && b?.lng ? { lat: Number(b.lat), lng: Number(b.lng) } : null
  })()

  // Distancia de la ruta (km) para el estimado por tarjeta de vehículo.
  // 1 llamada por destino (RPC get_route_distance, cacheada en memoria).
  // El precio real SIEMPRE lo calcula calculate_fare al cotizar / pedir.
  useEffect(() => {
    let cancelled = false

    if (!origin || !routeDestPoint) {
      setRouteKm(null)
      setRouteSource(null)
      return
    }

    const key = [
      origin.lat.toFixed(5),
      origin.lng.toFixed(5),
      routeDestPoint.lat.toFixed(5),
      routeDestPoint.lng.toFixed(5)
    ].join('|')

    const cached = routeCache.get(key)
    if (cached && Date.now() - cached.ts < ROUTE_TTL_MS) {
      setRouteKm(cached.data.distance_km)
      setRouteSource(cached.data.source)
      return
    }

    void (async () => {
      const { data, error } = await supabase.rpc('get_route_distance', {
        p_origin_lat: origin.lat,
        p_origin_lng: origin.lng,
        p_dest_lat: routeDestPoint.lat,
        p_dest_lng: routeDestPoint.lng
      })
      if (cancelled || error || !data) return

      const res = data as RouteDistance
      if (routeCache.size > 100) routeCache.clear()
      routeCache.set(key, { ts: Date.now(), data: res })
      setRouteKm(res.distance_km)
      setRouteSource(res.source)
    })()

    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin?.lat, origin?.lng, routeDestPoint?.lat, routeDestPoint?.lng])

  // Disponibilidad real por categoría (polling barato: 1 request/min,
  // solo con la pestaña visible y sin viaje activo)
  const loadAvailability = async () => {
    if (!selectedCityId) return
    const { data, error } = await supabase.rpc('get_available_driver_counts', { p_zone_id: selectedCityId })
    if (error || !data) return
    const map: Record<string, number> = {}
    const busyMap: Record<string, number> = {}
    ;(data as Array<{ category: string; available: number; busy?: number }>).forEach((r) => {
      map[r.category] = Number(r.available) || 0
      busyMap[r.category] = Number(r.busy) || 0
    })
    setDriverCounts(map)
    setDriverBusy(busyMap)
  }

  // Mensaje cuando no hay disponibles: si hay conductores de esa categoría
  // pero todos están en viaje, se lo decimos claro.
  const mensajeSinDisponibles = (catName: string, label: string) => {
    const ocupados = driverBusy[catName] || 0
    return ocupados > 0
      ? `🚕 Todos los ${label} están en viaje ahora. Prueba en unos minutos o elige otro vehículo.`
      : `🕐 No hay ${label} disponibles ahora. Elige otro vehículo o intenta más tarde.`
  }

  useEffect(() => {
    if (!selectedCityId) return
    void loadAvailability()
    const refresh = () => {
      if (document.visibilityState === 'visible' && !activeRide) void loadAvailability()
    }
    const timer = setInterval(refresh, 60000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCityId, activeRide])

  // Sectores del panel de destino: solo filtro por texto
  const barriosFiltrados = barrios.filter((b) =>
    b.name.toLowerCase().includes(destSearch.trim().toLowerCase())
  )

  const sheetBarrio = barrios.find((b) => b.id === sheetBarrioId)

  const cityPolygon = selectedCity?.polygon
  const pinOutside = !!(sheetPin && cityPolygon) &&
    !isPointInGeoJson(sheetPin.lat, sheetPin.lng, cityPolygon)
  const barrioOutside = !!(sheetBarrio?.lat && sheetBarrio?.lng && cityPolygon) &&
    !isPointInGeoJson(Number(sheetBarrio.lat), Number(sheetBarrio.lng), cityPolygon)

  const pinDetection = sheetPin ? nearestBarrio(sheetPin, barrios) : null
  const pinHint = (() => {
    if (!sheetPin) return null
    if (pinOutside) {
      return {
        tone: 'error' as const,
        text: `Este punto está fuera del área de cobertura de ${selectedCity?.name || 'la ciudad'}. Muévelo o usa el sector.`
      }
    }
    if (!pinDetection) return null
    const distance = pinDetection.distanceMeters
    const distText = distance < 1000
      ? `${Math.round(distance)} m`
      : `${(distance / 1000).toFixed(1)} km`

    if (distance > 10000) {
      return {
        tone: 'warn' as const,
        text: `El pin está muy lejos de los sectores de la ciudad (${distText}). Se usará ${pinDetection.barrio.name} para la tarifa; muévelo o usa el sector.`
      }
    }
    if (distance > 1000) {
      return {
        tone: 'warn' as const,
        text: `El pin está a ${distText} de la referencia más cercana (${pinDetection.barrio.name}). Se usará ese sector para la tarifa.`
      }
    }
    if (pinDetection.barrio.id !== sheetBarrioId) {
      return {
        tone: 'warn' as const,
        text: `El pin está en ${pinDetection.barrio.name} (a ${distText} de su referencia). Se usará ese sector.`
      }
    }
    return {
      tone: 'ok' as const,
      text: `Sector: ${pinDetection.barrio.name} · a ${distText} de la referencia`
    }
  })()

  // Texto contextual del botón Continuar según qué paso falta
  const botonContinuarTexto = () => {
    if (!origin) return '📌 Usa tu ubicación para continuar'
    if (!destBarrioId) return '📍 Ingresa tu destino para continuar'
    if (!selectedCategory) return '🛵 Elige tu vehículo para continuar'
    return 'Continuar'
  }

  // ── Si hay un viaje activo: el inicio muestra el aviso y bloquea nueva solicitud ──
  if (activeRide) {
    const statusInfo = ({
      buscando: { label: 'Buscando conductor…', icon: <Loader2 className="w-5 h-5 animate-spin" /> },
      aceptada: { label: 'Conductor en camino', icon: <Navigation className="w-5 h-5" /> },
      en_ruta: { label: 'En ruta al destino', icon: <Navigation className="w-5 h-5" /> },
      incidente: { label: 'Incidente en revisión', icon: <XCircle className="w-5 h-5" /> },
    } as Record<string, { label: string; icon: React.ReactNode }>)[activeRide.status] || {
      label: 'Viaje en curso',
      icon: <Navigation className="w-5 h-5" />,
    }

    return (
      <div className="min-h-screen bg-surface-50 pb-24">
        <div className="bg-primary-600 border-b border-primary-700 px-6 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <AppLogo variant="dark" />
              <div>
                <h1 className="text-lg font-bold text-white">BunRider</h1>
                <p className="text-xs text-white/80">Hola, {user?.full_name?.split(' ')[0]}</p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <SupportButton zoneId={selectedCityId || undefined} />
              <NotificationBell className="p-2 text-white hover:text-white/70 transition-colors" />
            </div>
          </div>
        </div>

        <div className="max-w-md mx-auto px-4 py-4 space-y-4">
          {error && <ErrorMessage id="home-error-banner" message={error} onDismiss={() => setError('')} />}

          {/* Viaje completado sin confirmar → confirmar aquí mismo */}
          {activeRide.status === 'completada' ? (
            <div className="card border-2 border-emerald-200 bg-emerald-50/50 p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                  <CheckCircle className="w-5 h-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-surface-800">Tu viaje finalizó</p>
                  <p className="text-sm text-surface-600">El conductor completó el viaje. Confírmalo para continuar.</p>
                </div>
              </div>

              <button
                onClick={handleConfirmCompletion}
                disabled={loading}
                className="btn-primary w-full"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Confirmar viaje'}
              </button>
              <button
                onClick={() => navigate(`/cliente/viaje/${activeRide.id}`)}
                className="btn-outline w-full"
              >
                Ver detalle
              </button>
            </div>
          ) : (
            /* Aviso de viaje en curso */
            <div className="card border-2 border-primary-200 bg-primary-50/50 p-5 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-full bg-primary-600 text-white flex items-center justify-center shrink-0">
                  {statusInfo.icon}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-surface-800">Tienes un viaje en curso</p>
                  <p className="text-sm text-surface-600">{statusInfo.label}</p>
                </div>
              </div>

              <div className="space-y-1.5 text-sm">
                <div className="flex justify-between gap-2">
                  <span className="text-surface-500">Destino</span>
                  <span className="font-medium text-surface-700 truncate text-right max-w-[60%]">
                    {activeRide.destination_barrio_name || activeRide.destination_address || '—'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-surface-500">Tarifa</span>
                  <span className="font-bold text-primary-600">{activeRide.final_fare_usd.toFixed(2)}$</span>
                </div>
              </div>

              <button onClick={() => navigate(`/cliente/viaje/${activeRide.id}`)} className="btn-primary w-full">
                Ver mi viaje
              </button>
            </div>
          )}

          <p className="text-xs text-surface-400 text-center">
            {activeRide.status === 'completada'
              ? 'Confirma tu viaje para poder pedir uno nuevo.'
              : 'Para pedir otro viaje espera a que finalice o cancele el actual.'}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-surface-50 pb-24">
      {/* Si el perfil no tiene ciudad, se le pide antes de usar la app */}
      <CityRequiredModal />

      <div className="bg-primary-600 border-b border-primary-700 px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <AppLogo variant="dark" />
            <div>
              <h1 className="text-lg font-bold text-white">BunRider</h1>
              <p className="text-xs text-white/80">Hola, {user?.full_name?.split(' ')[0]}</p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <SupportButton zoneId={selectedCityId || undefined} />
            <NotificationBell className="p-2 text-white hover:text-white/70 transition-colors" />
          </div>
        </div>
      </div>

      <div className="max-w-md mx-auto px-4 py-4 space-y-4">
        {error && <ErrorMessage id="home-error-banner" message={error} onDismiss={() => setError('')} />}

        {/* Selector de ciudad (multi-ciudad) */}
        {cities.length > 1 && (!user || !selectedCityId) && (
          <div className="card p-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MapPin className="w-4 h-4 text-primary-600 flex-shrink-0" />
              <span className="text-sm font-medium text-surface-700">Estás en:</span>
            </div>
            <select
              className="input w-auto py-1.5 text-sm font-medium"
              value={selectedCityId}
              onChange={(e) => handleSelectCity(e.target.value)}
              aria-label="Selecciona tu ciudad"
            >
              <option value="" disabled>Elige tu ciudad…</option>
              {cities.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
        )}
        {/* Modal de selección de ciudad (solo invitados sin zona elegida aún) */}
        {cities.length > 1 && !user && !selectedCityId && (
          <div className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-6">
            <div className="bg-white rounded-3xl p-6 w-full max-w-sm shadow-elevated animate-slide-up">
              <div className="w-12 h-12 bg-primary-50 rounded-2xl flex items-center justify-center mx-auto mb-3">
                <MapPin className="w-6 h-6 text-primary-600" />
              </div>
              <h2 className="text-lg font-bold text-surface-800 text-center mb-1">¿En qué ciudad estás?</h2>
              <p className="text-sm text-surface-500 text-center mb-5">
                Elige tu ciudad para ver sus destinos y poder solicitar un viaje.
              </p>
              <div className="space-y-2">
                {cities.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => handleSelectCity(c.id)}
                    className="w-full p-3 rounded-xl border-2 border-surface-200 bg-white text-left hover:border-primary-400 hover:bg-primary-50 transition-all"
                  >
                    <span className="font-medium text-surface-700">{c.name}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}



        {/* Invitado: atajo claro para resolver dudas por WhatsApp */}
        {!user && (
          <SupportButton variant="card" zoneId={selectedCityId || undefined} />
        )}

        {/* Activar notificaciones push (si no están activas) */}
        <PushNotificationCard />
        {banners.length > 0 && (
          <div
            className="relative overflow-hidden rounded-2xl shadow-card"
            onMouseEnter={() => setBannerPaused(true)}
            onMouseLeave={() => setBannerPaused(false)}
            onTouchStart={(e) => {
              setBannerPaused(true)
              touchStartX.current = e.touches[0].clientX
            }}
            onTouchEnd={(e) => {
              if (touchStartX.current !== null) {
                const delta = e.changedTouches[0].clientX - touchStartX.current
                touchStartX.current = null
                if (Math.abs(delta) >= 40) {
                  setBannerIndex((i) => {
                    const total = banners.length
                    return delta < 0 ? (i + 1) % total : (i - 1 + total) % total
                  })
                }
              }
              setBannerPaused(false)
            }}
          >
            {/* Pista con deslizamiento suave (GPU) — un banner a la vez */}
            <div
              className="flex transition-transform duration-500 ease-in-out"
              style={{ transform: `translateX(-${bannerIndex * 100}%)` }}
            >
              {banners.map((banner) => (
                <div key={banner.id} className="w-full flex-shrink-0">
                  {banner.image_url ? (
                    <img
                      src={banner.image_url}
                      alt={banner.title || 'Banner'}
                      loading="lazy"
                      className="w-full h-40 object-cover"
                    />
                  ) : (
                    <div className="w-full h-40 bg-gradient-to-br from-primary-600 to-accent-600 p-4 text-white flex flex-col justify-center">
                      <h3 className="font-semibold">{banner.title}</h3>
                      {banner.subtitle && <p className="text-sm text-white/80 mt-1">{banner.subtitle}</p>}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Indicadores */}
            {banners.length > 1 && (
              <div className="absolute bottom-2 left-0 right-0 flex justify-center gap-1.5">
                {banners.map((b, i) => (
                  <button
                    key={b.id}
                    onClick={() => setBannerIndex(i)}
                    aria-label={`Banner ${i + 1}`}
                    className={`h-2 rounded-full transition-all duration-300 ${
                      i === bannerIndex ? 'w-4 bg-white' : 'w-2 bg-white/50'
                    }`}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* ¿A dónde quieres ir? — una sola interacción */}
        <div className="flex gap-3">
          {/* Ruta lateral: punto destino → línea punteada → punto recogida */}
          <div className="flex flex-col items-center pt-14 pb-14 shrink-0" aria-hidden="true">
            <div className="w-2.5 h-2.5 rounded-full bg-primary-600 ring-4 ring-primary-100 shrink-0" />
            <div className="flex-1 w-0 min-h-8 my-1 border-l-2 border-dashed border-primary-300" />
            <div className="w-2.5 h-2.5 rounded-full bg-primary-600 ring-4 ring-primary-100 shrink-0" />
          </div>

          <div className="flex-1 min-w-0 space-y-2">
            <div className="card space-y-3">
              <h2 className="font-semibold text-surface-800 text-lg">¿A dónde quieres ir?</h2>

          {destBarrioId && destAddress ? (
            <button
              onClick={() => { setSheetBarrioId(destBarrioId); setSheetAddress(destAddress); setSheetPin(destPin); setShowDestSheet(true) }}
              className="w-full text-left card-hover flex items-center gap-3"
            >
              <div className="w-10 h-10 bg-primary-50 rounded-xl flex items-center justify-center text-primary-600">
                <MapPin className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-surface-800">
                    {barrios.find((b) => b.id === destBarrioId)?.name || 'Destino'}
                  </p>
                <p className="text-xs text-surface-500 truncate">{destAddress}</p>
                {destPin && <span className="badge-success mt-1 inline-block">Punto exacto marcado</span>}
              </div>
              <span className="text-xs font-medium text-primary-600">Cambiar</span>
            </button>
          ) : (
            <button
              id="ingresar-destino-btn"
              onClick={() => { setSheetBarrioId(''); setSheetAddress(''); setSheetPin(null); setShowDestSheet(true) }}
              className="btn-primary w-full"
            >
              <MapPin className="w-4 h-4" />
              Ingresar destino
            </button>
          )}
        </div>

            <div className="card space-y-3">
              <h2 className="font-semibold text-surface-800 text-lg">¿Dónde te recogemos?</h2>

        {/* Botón compacto de ubicación */}
        <button
          id="ubicacion-btn"
          onClick={getCurrentLocation}
          disabled={gpsLoading}
          className={`${origin ? 'btn-outline' : 'btn-primary'} w-full justify-center transition-all duration-300 ${pulseUbicacion ? 'animate-pulse ring-4 ring-primary-300 shadow-soft scale-[1.02]' : ''}`}
        >
          {gpsLoading ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : origin ? (
            <CheckCircle className="w-5 h-5 text-emerald-600" />
          ) : (
            <Navigation className="w-5 h-5" />
          )}
          <span>{origin ? 'Ubicación actualizada' : 'Usar mi ubicación actual'}</span>
        </button>

          {origin && (
            <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium w-fit mx-auto ${
              inCoverage ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'
            }`}>
              {inCoverage ? '✅ Dentro del área de cobertura' : '❌ Fuera del área de cobertura'}
            </div>
          )}

          {/* Referencia obligatoria de recogida (guía al conductor si falla el GPS) */}
          {origin && (
            <div className="space-y-1.5">
              <label className="label" htmlFor="origin-reference">Referencia de tu dirección *</label>
              <input
                id="origin-reference"
                ref={referenciaRef}
                type="text"
                className={`input ${referenciaResaltada ? ' border-amber-400 ring-2 ring-amber-300' : ''}`}
                placeholder="Ej: casa verde, portón negro, frente a la farmacia"
                value={originReference}
                onChange={(e) => {
                  refTouchedRef.current = true
                  setOriginReference(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    continuarConReferencia()
                  }
                }}
                maxLength={120}
                autoComplete="off"
              />

              {/* Cierra el teclado y sigue el flujo (vehiculos o destino) */}
              <button
                type="button"
                onClick={continuarConReferencia}
                className="btn-primary w-full justify-between"
              >
                <span>Listo</span>
                <ChevronDown className="w-4 h-4" />
              </button>
            </div>
          )}
            </div>
          </div>
        </div>

        {/* Mapa */}
        <div className="h-48 rounded-2xl overflow-hidden shadow-card relative z-0 map-static">
          <MapContainer
            center={origin || cityCenterTuple || SOCOPO_CENTER}
            zoom={14}
            className="h-full w-full"
            dragging={false}
            touchZoom={false}
            scrollWheelZoom={false}
          >
          <TileLayer
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          />
          <MapCenterController target={origin || cityCenter} />
          {origin && <Marker position={[origin.lat, origin.lng]} icon={userIcon} />}
          <MapClickHandler onSelect={(lat, lng) => handleSelectDestOnMap(lat, lng)} />
          </MapContainer>
          <div className="absolute bottom-2 left-2 bg-white/90 rounded-lg px-2 py-1 text-[10px] text-surface-500 z-[1000]">
            {origin ? '📍 Tu ubicación actual' : 'Usa el botón "Añadir mi ubicación actual"'}
          </div>
        </div>

        {favorites.length > 0 && (
          <div>
            <h2 className="text-sm font-semibold text-surface-600 mb-2">Lugares guardados</h2>
            <div className="flex gap-2 overflow-x-auto -mx-4 px-4">
              {favorites.map((fav) => (
                <button
                  key={fav.id}
                  onClick={() => handleSelectFavorite(fav)}
                  className="flex-shrink-0 flex items-center gap-2 bg-white border-2 border-surface-100 rounded-xl px-3 py-2 text-sm text-surface-600 hover:border-primary-300 hover:text-primary-600 transition-colors"
                >
                  <Star className="w-4 h-4 text-amber-400" />
                  {fav.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <div id="vehicles-select">
          <h2 className="text-lg font-semibold text-surface-800 mb-3">Elige tu vehículo</h2>
          <div className="grid grid-cols-3 gap-3">
            {categories.map((cat) => {
              const count = driverCounts[cat.name]
              const noDisponible = count === 0
              const originExtra = getOriginExtraForCategory(cat.name)
              const destExtra = getExtraForCategory(barrios.find((b) => b.id === destBarrioId), cat.name)
              const sectorExtra = originExtra + destExtra
              const distanceExtra = getDistanceExtraForCategory(cat)
              const estimated = cat.base_fare_usd + sectorExtra + distanceExtra
              return (
                <button
                  key={cat.id}
                  onClick={() => {
                    if (noDisponible) {
                      setError(mensajeSinDisponibles(cat.name, cat.display_name))
                      return
                    }
                    setSelectedCategory(cat.name)
                  }}
                  disabled={noDisponible}
                  aria-disabled={noDisponible}
                  className={`p-4 rounded-2xl border-2 transition-all duration-200 ${
                    noDisponible
                      ? 'opacity-50 cursor-not-allowed border-surface-200 bg-surface-50'
                      : selectedCategory === cat.name
                        ? 'border-primary-600 bg-primary-50 shadow-soft'
                        : 'border-surface-200 bg-white hover:border-surface-300'
                  }`}
                >
                  <div className={`mx-auto mb-2 ${selectedCategory === cat.name && !noDisponible ? 'text-primary-600' : 'text-surface-400'}`}>
                    {cat.icon ? <span className="text-3xl leading-none">{cat.icon}</span> : (categoryIcons[cat.name as keyof typeof categoryIcons] || <Car className="w-8 h-8 mx-auto" />)}
                  </div>
                  <span className={`block text-[13px] font-semibold leading-tight ${selectedCategory === cat.name && !noDisponible ? 'text-primary-700' : 'text-surface-600'}`}>
                    {cat.display_name}
                  </span>
                  <span className="block text-base font-bold text-primary-600 mt-0.5">
                    {fmt(estimated)}
                  </span>
                  <span className="mt-0.5 flex items-center justify-center gap-1 text-[11px] font-medium text-surface-600">
                    <Users className="w-3 h-3" />
                    {cat.max_passengers} pasajero{cat.max_passengers === 1 ? '' : 's'}
                  </span>
                  {noDisponible && (
                    <span className="mt-1 inline-block rounded-full bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
                      No disponible
                    </span>
                  )}
                  {!noDisponible && sectorExtra > 0 && (
                    <span
                      className="mt-1 inline-block rounded-full bg-accent-50 border border-accent-200 px-1.5 py-0.5 text-[10px] font-semibold text-accent-700"
                      title="Incluye recargos del sector de origen y de destino"
                    >
                      +{fmt(sectorExtra)} sector
                    </span>
                  )}
                  {!noDisponible && distanceExtra > 0 && (
                    <span
                      className="mt-1 inline-block rounded-full bg-accent-50 border border-accent-200 px-1.5 py-0.5 text-[10px] font-semibold text-accent-700"
                      title={`Ruta de ${fmtKm(routeKm)} (incluye ${cat.included_km ?? 4} km)`}
                    >
                      +{fmt(distanceExtra)} ruta
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {/* Resumen del vehiculo elegido: lectura grande del extra del sector */}
          {(() => {
            const cat = categories.find((c) => c.name === selectedCategory)
            if (!cat) return null
            const originExtra = getOriginExtraForCategory(cat.name)
            const destBarrio = barrios.find((b) => b.id === destBarrioId)
            const destExtra = getExtraForCategory(destBarrio, cat.name)
            const distanceExtra = getDistanceExtraForCategory(cat)
            const estimated = cat.base_fare_usd + originExtra + destExtra + distanceExtra
            return (
              <div className="mt-3 flex items-center gap-2.5 rounded-xl border-2 border-primary-100 bg-primary-50/70 px-3 py-2.5">
                <span className="text-2xl leading-none">{cat.icon || '🚗'}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold text-surface-800">
                    {cat.display_name} · hasta {cat.max_passengers} pasajero{cat.max_passengers === 1 ? '' : 's'}
                  </p>
                  <p className="text-[11px] text-surface-600 mt-0.5">
                    Base {fmt(cat.base_fare_usd)}
                    {originExtra > 0 && ` + ${fmt(originExtra)} sector origen`}
                    {destExtra > 0 && ` + ${fmt(destExtra)} ${destBarrio?.name || 'destino'}`}
                    {distanceExtra > 0 && ` + ${fmt(distanceExtra)} recorrido (${fmtKm(routeKm)})`}
                  </p>
                </div>
                <div className="text-right flex-shrink-0">
                  <p className="text-[10px] uppercase tracking-wide text-surface-500">Estimado</p>
                  <p className="text-base font-bold text-primary-700">{fmt(estimated)}</p>
                </div>
              </div>
            )
          })()}
        </div>

        {hasActiveCoupons && (
          <div>
            <input
              type="text"
              className="input"
              placeholder="Código de cupón (opcional)"
              value={couponCode}
              onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
            />
            {couponFeedback && (
              <p className={`text-xs mt-1 ${couponFeedback.ok ? 'text-emerald-600' : 'text-red-500'}`}>
                {couponFeedback.ok ? `🎟️ ${couponFeedback.message}` : `⚠️ ${couponFeedback.message}`}
              </p>
            )}
          </div>
        )}

        <button
          onClick={handleCalculateFare}
          className="btn-primary w-full"
          disabled={loading || !origin || !inCoverage || !destBarrioId || !destAddress || !selectedCategory}
        >
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : botonContinuarTexto()}
        </button>

        {/* Visitante: opciones de cuenta en la parte inferior para no quedar atrapado */}
        {!user && (
          <div className="card p-4 text-center space-y-3 border-primary-100 bg-primary-50/40">
            <p className="text-sm text-surface-600">
              ¿Quieres pedir un viaje o guardar tus lugares favoritos?{' '}
              <span className="font-semibold text-surface-800">Crea tu cuenta o inicia sesión</span> — es gratis y
              tardas menos de un minuto.
            </p>
            <button onClick={() => goToAuth('/login?redirect=/cliente')} className="btn-primary w-full">
              <LogIn className="w-4 h-4" /> Iniciar sesión
            </button>
            <button onClick={() => goToAuth('/registro?redirect=/cliente')} className="btn-outline w-full">
              <UserPlus className="w-4 h-4" /> Crear cuenta
            </button>
          </div>
        )}
      </div>

      {/* Bottom sheet de destino — UNA sola interacción: sector + dirección integrados */}
      {showDestSheet && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end justify-center" onClick={() => setShowDestSheet(false)}>
          <div className="bottom-sheet max-w-md w-full" onClick={(e) => e.stopPropagation()}>
            <div className="bottom-sheet-handle" />
            <h2 className="text-xl font-bold text-surface-800 mb-3">¿A dónde quieres ir?</h2>
            {/* Invitado: se le dice claramente que puede curiosear sin cuenta */}
            {!user && (
              <p className="text-xs text-surface-500 bg-primary-50/60 border border-primary-100 rounded-xl px-3 py-2 mb-3">
                Estás explorando como invitado: elige tu sector y escribe la dirección. Para pedir el viaje te
                pediremos iniciar sesión.
              </p>
            )}

            {/* Nunca una lista vacía sin salida: si falta la ciudad se elige aquí
                mismo, y si falló la carga se ofrece Reintentar. */}
            {!selectedCityId && cities.length > 1 ? (
              <div className="space-y-2 mb-4">
                <p className="text-sm text-surface-500 mb-1">Elige tu ciudad para ver sus sectores:</p>
                {cities.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => handleSelectCity(c.id)}
                    className="w-full p-3 rounded-xl border-2 border-surface-200 bg-white text-left hover:border-primary-400 hover:bg-primary-50 transition-all"
                  >
                    <span className="font-medium text-surface-700">📍 {c.name}</span>
                  </button>
                ))}
              </div>
            ) : !selectedCityId && citiesError ? (
              <div className="text-center py-4 mb-4 space-y-3">
                <p className="text-sm text-red-500">{citiesError}</p>
                <button onClick={() => loadCities()} className="btn-outline">
                  Reintentar
                </button>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  className="input mb-3"
                  placeholder="🔍 Buscar lugar..."
                  value={destSearch}
                  onChange={(e) => setDestSearch(e.target.value)}
                />

                {/* Lugares guardados: acceso rapido a los destinos de siempre */}
                {!destSearch.trim() && favorites.length > 0 && (
                  <div className="mb-3">
                    <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-surface-500">
                      Lugares guardados
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {favorites.map((fav) => (
                        <button
                          key={fav.id}
                          onClick={() => applyFavoriteToSheet(fav)}
                          className="flex items-start gap-2 rounded-xl border-2 border-surface-200 bg-white p-3 text-left transition-colors hover:border-primary-300 hover:bg-primary-50"
                          aria-label={`Usar ${fav.name} como destino`}
                        >
                          <Star className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-400" />
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-semibold text-surface-800">{fav.name}</span>
                            {fav.address && (
                              <span className="mt-0.5 block truncate text-xs text-surface-500">{fav.address}</span>
                            )}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {!destSearch.trim() && favorites.length === 0 && (
                  <p className="mb-3 rounded-xl border border-dashed border-surface-200 bg-surface-50 px-3 py-2 text-xs text-surface-500">
                    Aún no tienes lugares guardados. Al terminar un viaje podrás guardar el destino
                    (Casa, Trabajo…) y aparecerá aquí.
                  </p>
                )}

                <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-surface-500">
                  Todos los sectores
                </p>

                {/* Lista de lugares filtrados: con estados claros (cargando, error, vacío) */}
                <div className="space-y-2 mb-4 max-h-[32vh] overflow-y-auto">
                  {loadingBarrios ? (
                    <div className="flex items-center justify-center gap-2 py-6 text-sm text-surface-500">
                      <Loader2 className="w-4 h-4 animate-spin" /> Cargando sectores…
                    </div>
                  ) : barriosError ? (
                    <div className="text-center py-4 space-y-3">
                      <p className="text-sm text-red-500">{barriosError}</p>
                      <button
                        onClick={() => (selectedCityId ? loadBarrios(selectedCityId, true) : loadCities())}
                        className="btn-outline"
                      >
                        Reintentar
                      </button>
                    </div>
                  ) : barrios.length === 0 ? (
                    <p className="text-center text-sm text-surface-500 py-6">
                      {cities.length === 0
                        ? 'No hay zonas disponibles por ahora.'
                        : 'Esta ciudad todavía no tiene sectores cargados.'}
                    </p>
                  ) : barriosFiltrados.length === 0 ? (
                    <p className="text-center text-sm text-surface-500 py-6">
                      No hay resultados para tu búsqueda.
                    </p>
                  ) : (
                    barriosFiltrados.map((barrio) => (
                      <button
                        key={barrio.id}
                        onClick={() => { setSheetBarrioId(barrio.id); setSheetPin(null) }}
                        className={`w-full p-3 rounded-xl border-2 text-left transition-all ${
                          sheetBarrioId === barrio.id
                            ? 'border-primary-600 bg-primary-50 shadow-soft'
                            : 'border-surface-200 bg-white hover:border-surface-300'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span>{barrio.tipo === 'urbanizacion' ? '🏢' : barrio.tipo === 'sector' ? '📍' : '🏘️'}</span>
                            <span className={`text-sm font-medium truncate ${sheetBarrioId === barrio.id ? 'text-primary-700' : 'text-surface-700'}`}>
                              {barrio.name}
                            </span>
                          </div>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </>
            )}

            {/* Campo de dirección — aparece en el mismo panel al seleccionar sector */}
            {sheetBarrioId && (
              <div className="animate-slide-up mb-4">
                <div className="relative">
                  <Search className="absolute left-3 top-4 w-5 h-5 text-surface-400" />
                  <textarea
                    ref={destAddressRef}
                    rows={3}
                    className="input pl-10 min-h-[96px] resize-none leading-relaxed py-3"
                    placeholder="Escribe tu dirección exacta..."
                    value={sheetAddress}
                    onChange={(e) => setSheetAddress(e.target.value)}
                    onFocus={() => {
                      // Scroll suave al botón de confirmar mientras el teclado está abierto
                      setTimeout(() => {
                        document.getElementById('confirm-destino-btn')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                      }, 300)
                    }}
                  />
                </div>
              </div>
            )}

            {sheetBarrio?.lat && sheetBarrio?.lng && (
              <div className="animate-slide-up mb-4">
                <DestinationPinPicker
                  center={{ lat: Number(sheetBarrio.lat), lng: Number(sheetBarrio.lng) }}
                  value={sheetPin}
                  onChange={setSheetPin}
                  hint={pinHint}
                  coveragePolygon={cityPolygon}
                  blocked={pinOutside}
                />
              </div>
            )}

            {barrioOutside && !sheetPin && (
              <p className="text-xs text-red-600 font-medium mb-3">
                Este sector está fuera del área de cobertura. Elige otro sector.
              </p>
            )}

            {/* Se oculta mientras el usuario debe elegir ciudad o reintentar:
                así nunca se ve un botón deshabilitado sin explicación */}
            {!selectedCityId && (cities.length > 1 || !!citiesError) ? null : (
            <button
              id="confirm-destino-btn"
              onClick={() => {
                setDestBarrioId(sheetPin && pinDetection ? pinDetection.barrio.id : sheetBarrioId)
                setDestAddress(sheetAddress)
                setDestPin(sheetPin)
                setShowDestSheet(false)
                setTimeout(() => {
                  if (!origin) {
                    // Aún no tiene ubicación → llevar atención al botón de GPS con pulso
                    document.getElementById('ubicacion-btn')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    setPulseUbicacion(true)
                    setTimeout(() => setPulseUbicacion(false), 2500)
                  } else {
                    // Ya tiene ubicación → scroll normal a vehículos
                    document.getElementById('vehicles-select')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }
                }, 400)
              }}
              className="btn-primary w-full"
              disabled={!sheetBarrioId || !sheetAddress.trim() || (sheetPin ? pinOutside : barrioOutside)}
            >
              Confirmar destino
            </button>
            )}
          </div>
        </div>
      )}

      {/* Bloqueo por deuda en la billetera */}
      {showDebtBlock && (
        <div className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-6">
          <div className="bg-white rounded-3xl p-6 w-full max-w-sm shadow-elevated">
            <button
              onClick={() => setShowDebtBlock(false)}
              className="float-right text-surface-400 hover:text-surface-600 transition-colors"
              aria-label="Cerrar"
            >
              <X className="w-5 h-5" />
            </button>
            <div className="flex flex-col items-center text-center">
              <div className="w-16 h-16 bg-red-50 rounded-2xl flex items-center justify-center mb-4">
                <AlertTriangle className="w-8 h-8 text-red-600" />
              </div>
              <h2 className="text-xl font-bold text-surface-800 mb-2">Tienes un saldo pendiente</h2>
              <p className="text-sm text-surface-500 mb-2">
                Debes <strong className="text-red-600">{fmt(debtAmount)}</strong> en tu billetera.
              </p>
              <p className="text-sm text-surface-500 mb-6">
                Recarga al menos {fmt(debtAmount)} para volver a pedir viajes.
              </p>
            </div>
            <button
              onClick={() => {
                setShowDebtBlock(false)
                navigate('/cliente/billetera')
              }}
              className="btn-primary w-full"
            >
              Recargar ahora
            </button>
            <button
              onClick={() => setShowDebtBlock(false)}
              className="btn-outline w-full mt-2"
            >
              Ahora no
            </button>
          </div>
        </div>
      )}

      {/* Modal de inicio de sesión requerido */}
      {showLoginPrompt && (
        <div className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-6">
          <div className="bg-white rounded-3xl p-6 w-full max-w-sm shadow-elevated">
            <button
              onClick={() => setShowLoginPrompt(false)}
              className="float-right text-surface-400 hover:text-surface-600 transition-colors"
              aria-label="Cerrar"
            >
              <X className="w-5 h-5" />
            </button>
            <div className="flex flex-col items-center text-center">
              <div className="w-16 h-16 bg-primary-50 rounded-2xl flex items-center justify-center mb-4">
                <LogIn className="w-8 h-8 text-primary-600" />
              </div>
              <h2 className="text-xl font-bold text-surface-800 mb-2">Inicia sesión para continuar</h2>
              <p className="text-sm text-surface-500 mb-6">
                Necesitas una cuenta para solicitar tu viaje. Inicia sesión o regístrate en menos de un minuto.
              </p>
            </div>
            <button
              onClick={() => goToAuth('/login?redirect=/cliente')}
              className="btn-primary w-full"
            >
              Iniciar sesión
            </button>
            <button
              onClick={() => goToAuth('/registro?redirect=/cliente')}
              className="btn-outline w-full mt-2"
            >
              Crear cuenta
            </button>
          </div>
        </div>
      )}

      {showFareSheet && fare && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end justify-center" onClick={() => setShowFareSheet(false)}>
          <div className="bottom-sheet max-w-md w-full" onClick={(e) => e.stopPropagation()}>
            <div className="bottom-sheet-handle" />
            <h2 className="text-xl font-bold text-surface-800 mb-4">Detalle del viaje</h2>

            <div className="space-y-3 mb-6">
              {/* Desglose real: base + recargos por sector (ej. Bumbum) + cupon */}
              <div className="rounded-xl bg-surface-50 p-3">
                <PriceBreakdown
                  baseFare={fare.base_fare}
                  originSurcharge={fare.origin_surcharge}
                  originLabel={fare.origin_barrio_name}
                  destinationSurcharge={fare.destination_surcharge}
                  destinationLabel={fare.destination_barrio_name}
                  distanceKm={fare.distance_km}
                  distanceCharge={fare.distance_extra_usd}
                  discount={fare.discount}
                  couponCode={fare.coupon_code}
                  total={fare.final_fare}
                  totalLabel="Total a pagar"
                />
              </div>

              {/* Estado del cupón: aplicado o el motivo por el que no aplica */}
              {fare.coupon_id && fare.discount > 0 ? (
                <div className="rounded-xl p-3 bg-emerald-50 border-2 border-emerald-200 animate-fade-in" role="status">
                  <p className="text-sm font-semibold text-emerald-700">
                    🎟️ Cupón {fare.coupon_code} aplicado
                  </p>
                  <p className="text-xs text-emerald-600 mt-0.5">
                    Ahorras {fmt(fare.discount)} en este viaje
                  </p>
                </div>
              ) : couponCode.trim() ? (
                <div className="rounded-xl p-3 bg-amber-50 border-2 border-amber-200 animate-fade-in" role="alert">
                  <p className="text-sm font-semibold text-amber-700">Cupón no aplicado</p>
                  <p className="text-xs text-amber-600 mt-0.5">
                    {fare.coupon_message || 'Ese cupón no existe o no está disponible'}
                  </p>
                </div>
              ) : null}

              {/* Total en bolívares si Pago Móvil está seleccionado */}
              {selectedPaymentMethod?.toLowerCase().includes('pago') && exchangeRate > 0 && (
                <div className="bg-surface-50 rounded-xl p-3">
                  <div className="flex justify-between items-baseline gap-3">
                    <span className="text-sm text-surface-500">Total en bolívares</span>
                    <span className="text-lg font-bold text-surface-800">
                      {fmtBs(usdToBs(fare.final_fare, exchangeRate))}
                    </span>
                  </div>
                  <p className="text-xs text-surface-500 mt-1">
                    Tasa: {fmtBs(exchangeRate)} por 1,00$
                  </p>
                </div>
              )}

              {/* Método de pago */}
              <div>
                <label className="label">Método de pago *</label>
                <div className="grid grid-cols-2 gap-2">
                  {paymentMethods.map((method) => (
                    <button
                      key={method.id}
                      type="button"
                      onClick={() => {
                        setSelectedPaymentMethod(method.name)
                        // Los billetes solo tienen sentido en efectivo
                        if (method.name !== 'Efectivo') setCashBills(null)
                      }}
                      className={`p-3 rounded-xl border-2 text-sm font-medium transition-all ${
                        selectedPaymentMethod === method.name
                          ? 'border-primary-600 bg-primary-50 text-primary-700'
                          : 'border-surface-200 text-surface-600'
                      }`}
                    >
                      {method.name}
                    </button>
                  ))}
                </div>
              </div>

              {/* Billetes: solo cuando el pago es en efectivo */}
              {selectedPaymentMethod === 'Efectivo' && (
                <CashPaymentPicker
                  fareUsd={fare.final_fare}
                  value={cashBills}
                  onChange={setCashBills}
                />
              )}

              {/* Aviso preventivo de saldo insuficiente (Billetera) — visible sin scroll */}
              {selectedPaymentMethod === 'Billetera' && walletBalance !== null && walletBalance < fare.final_fare && (
                <div className="bg-amber-50 border-2 border-amber-200 rounded-xl p-3 flex items-start gap-2 animate-fade-in" role="alert">
                  <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-amber-700">Saldo insuficiente en billetera</p>
                    <p className="text-xs text-amber-600 mt-0.5">
                      Tienes {fmt(walletBalance)} y este viaje cuesta {fmt(fare.final_fare)}. Recarga tu billetera o elige otro método de pago.
                    </p>
                  </div>
                </div>
              )}

              {/* Campos del método seleccionado (con botón copiar) */}
              {getSelectedMethod() && getSelectedMethodFields().length > 0 && (
                <div>
                  <label className="label">Datos para pagar</label>
                  <div className="space-y-2">
                    {getSelectedMethodFields().map((field) => (
                      <div key={field.id} className="flex items-center justify-between bg-surface-50 rounded-lg p-2">
                        <div className="min-w-0">
                          <p className="text-xs text-surface-400">{field.label}</p>
                          <p className="text-sm font-medium text-surface-700 truncate">{field.value}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCopyField(field.value)}
                          className="ml-2 flex-shrink-0 p-2 rounded-lg text-primary-600 hover:bg-primary-50 transition-colors"
                          aria-label={`Copiar ${field.label}`}
                        >
                          {copiedField === field.value ? (
                            <Check className="w-4 h-4 text-emerald-600" />
                          ) : (
                            <Copy className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Carga de comprobante si el método lo requiere */}
              {getSelectedMethod()?.proof_required && (
                <div>
                  <label className="label">Comprobante del pago *</label>
                  <label className="flex flex-col items-center justify-center w-full h-24 border-2 border-dashed border-surface-200 rounded-xl cursor-pointer hover:border-primary-400 transition-colors">
                    {proofFile ? (
                      <div className="text-center">
                        <Check className="w-6 h-6 text-emerald-600 mx-auto mb-1" />
                        <span className="text-xs text-surface-600 truncate max-w-[200px] block">{proofFile.name}</span>
                      </div>
                    ) : (
                      <div className="text-center">
                        <Upload className="w-6 h-6 text-surface-400 mx-auto mb-1" />
                        <span className="text-xs text-surface-500">Toca para subir captura del pago</span>
                      </div>
                    )}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => setProofFile(e.target.files?.[0] || null)}
                    />
                  </label>
                </div>
              )}
            </div>

            {/* Aviso de error del viaje aquí mismo (saldo insuficiente, etc.) — sin scroll */}
            {error && <ErrorMessage message={error} onDismiss={() => setError('')} />}

            <button
              onClick={handleRequestRide}
              className="btn-primary w-full"
              disabled={
                loading ||
                !selectedPaymentMethod ||
                (selectedPaymentMethod === 'Efectivo' && !canSubmitCash(cashBills, fare.final_fare)) ||
                (getSelectedMethod()?.proof_required && !proofFile)
              }
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Solicitar viaje'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}