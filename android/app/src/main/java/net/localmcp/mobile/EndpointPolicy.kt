package net.localmcp.mobile

import android.net.Uri
import java.util.Locale

object EndpointPolicy {
    const val EMBEDDED_ASSET_HOST = "appassets.androidplatform.net"
    const val EMBEDDED_ORIGIN = "https://$EMBEDDED_ASSET_HOST"

    fun isPrivateOrLoopbackHost(rawHost: String?): Boolean {
        val host = rawHost?.trim()?.lowercase(Locale.US)?.trim('[', ']')?.trimEnd('.') ?: return false
        if (host.isEmpty()) return false
        if (host == "localhost" || host == "::1" || host == "0:0:0:0:0:0:0:1" || host == "::" || host == "0:0:0:0:0:0:0:0" || host == "0.0.0.0") return true
        if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".localhost")) return true
        if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
            if (host.contains(':')) return true
        }
        val mappedPrefix = when {
            host.startsWith("::ffff:") -> "::ffff:"
            host.startsWith("0:0:0:0:0:ffff:") -> "0:0:0:0:0:ffff:"
            else -> ""
        }
        if (mappedPrefix.isNotEmpty()) {
            val tail = host.removePrefix(mappedPrefix)
            val octets = if (tail.contains('.')) {
                val p = tail.split('.')
                if (p.size == 4) p.map { it.toIntOrNull() } else emptyList()
            } else {
                val h = tail.split(':')
                if (h.size == 2) {
                    val hi = h[0].toIntOrNull(16)
                    val lo = h[1].toIntOrNull(16)
                    if (hi != null && lo != null && hi in 0..0xFFFF && lo in 0..0xFFFF) {
                        listOf((hi shr 8) and 0xFF, hi and 0xFF, (lo shr 8) and 0xFF, lo and 0xFF)
                    } else emptyList()
                } else emptyList()
            }
            if (octets.size == 4 && octets.all { it != null && it in 0..255 }) {
                val a = octets[0]!!
                val b = octets[1]!!
                if (a == 0 || a == 127 || a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 169 && b == 254)) {
                    return true
                }
            }
        }
        val parts = host.split('.')
        if (parts.size != 4) return false
        val octets = parts.map { it.toIntOrNull() ?: return false }
        if (octets.any { it < 0 || it > 255 }) return false
        val a = octets[0]
        val b = octets[1]
        if (a == 0 || a == 127 || a == 10) return true
        if (a == 192 && b == 168) return true
        if (a == 172 && b in 16..31) return true
        if (a == 169 && b == 254) return true
        return false
    }

    private data class ParsedUriParts(val scheme: String, val host: String, val port: Int)

    private fun parseUriParts(clean: String): ParsedUriParts? {
        try {
            val uri = Uri.parse(clean)
            if (uri != null) {
                val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
                val host = uri.host?.trim()?.lowercase(Locale.US).orEmpty()
                return ParsedUriParts(scheme, host, uri.port)
            }
        } catch (_: Exception) {
        }
        return try {
            val jUri = java.net.URI(clean)
            val scheme = jUri.scheme?.lowercase(Locale.US) ?: return null
            val host = jUri.host?.trim()?.lowercase(Locale.US).orEmpty()
            ParsedUriParts(scheme, host, jUri.port)
        } catch (_: Exception) {
            null
        }
    }

    fun isAllowedNetworkUrl(rawUrl: String?): Boolean {
        val clean = rawUrl?.trim() ?: return false
        if (clean.isEmpty()) return false
        val parts = parseUriParts(clean) ?: return false
        val scheme = parts.scheme
        val host = parts.host
        if (host.isEmpty() && scheme != "data" && scheme != "blob" && scheme != "about") return false
        return when (scheme) {
            "https", "wss" -> true
            "http", "ws" -> isPrivateOrLoopbackHost(host)
            "data", "blob", "about" -> true
            else -> false
        }
    }

    fun normalizeOrigin(rawUrl: String?): String? {
        val clean = rawUrl?.trim() ?: return null
        if (clean.isEmpty()) return null
        val parts = parseUriParts(clean) ?: return null
        val scheme = parts.scheme
        val rawHost = parts.host
        if (rawHost.isEmpty()) return null
        if (scheme == "http" && !isPrivateOrLoopbackHost(rawHost)) return null
        if (scheme != "http" && scheme != "https") return null
        val host = if (rawHost.contains(':') && !rawHost.startsWith("[")) "[$rawHost]" else rawHost
        val port = parts.port
        val defaultPort = if (scheme == "https") 443 else 80
        val portSuffix = if (port > 0 && port != defaultPort) ":$port" else ""
        return "$scheme://$host$portSuffix"
    }
}
