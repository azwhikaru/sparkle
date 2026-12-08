import { useLayoutEffect, type ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { markInitialContentPartReady } from '@renderer/utils/startup'
import { isAndroid, supportsGateway } from '@renderer/utils/init'
import {
  Connections,
  DNS,
  Logs,
  Mihomo,
  Gateway,
  Override,
  PreProxy,
  PostProxy,
  Profiles,
  Proxies,
  Resources,
  Rules,
  Settings,
  Sniffer,
  SubStore,
  Sysproxy,
  Tun
} from './route-pages'

export { useDeferredRoutePreload } from './route-pages'

function StartupRoute({ children }: { children: ReactNode }): ReactNode {
  useLayoutEffect(() => {
    markInitialContentPartReady('route')
  }, [])
  return children
}

function startupRoute(element: ReactNode): ReactNode {
  return <StartupRoute>{element}</StartupRoute>
}

const isAndroidNarrowInitial = (): boolean =>
  isAndroid && window.matchMedia('(max-width: 720px)').matches

const routes = [
  {
    path: '/home',
    element: startupRoute(isAndroid ? null : <Navigate to="/proxies" replace />)
  },
  {
    path: '/gateway',
    element: startupRoute(supportsGateway ? <Gateway /> : <Navigate to="/proxies" replace />)
  },
  {
    path: '/mihomo',
    element: startupRoute(<Mihomo />)
  },
  {
    path: '/sysproxy',
    element: startupRoute(
      isAndroid ? <Navigate to={isAndroidNarrowInitial() ? '/home' : '/proxies'} replace /> : <Sysproxy />
    )
  },
  {
    path: '/tun',
    element: startupRoute(<Tun />)
  },
  {
    path: '/preproxy',
    element: startupRoute(<PreProxy />)
  },
  {
    path: '/postproxy',
    element: startupRoute(<PostProxy />)
  },
  {
    path: '/proxies',
    element: startupRoute(<Proxies />)
  },
  {
    path: '/rules',
    element: startupRoute(<Rules />)
  },
  {
    path: '/resources',
    element: startupRoute(<Resources />)
  },
  {
    path: '/dns',
    element: startupRoute(<DNS />)
  },
  {
    path: '/sniffer',
    element: startupRoute(<Sniffer />)
  },
  {
    path: '/logs',
    element: startupRoute(<Logs />)
  },
  {
    path: '/connections',
    element: startupRoute(<Connections />)
  },
  {
    path: '/override',
    element: startupRoute(<Override />)
  },
  {
    path: '/profiles',
    element: startupRoute(<Profiles />)
  },
  {
    path: '/settings',
    element: startupRoute(<Settings />)
  },
  {
    path: '/substore',
    element: startupRoute(<SubStore />)
  },
  {
    path: '/',
    element: <Navigate to={isAndroidNarrowInitial() ? '/home' : '/proxies'} replace={isAndroid} />
  }
]

export default routes
