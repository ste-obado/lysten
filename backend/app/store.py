"""Key-value store for usage counters and the answer cache.

Redis in production (shared between workers, survives restarts).
In-memory fallback for local development only.
"""
import time

from .config import settings


class MemoryKV:
    def __init__(self) -> None:
        self.d: dict = {}

    def _live(self, k):
        v = self.d.get(k)
        if v and v[1] and v[1] < time.time():
            del self.d[k]
            return None
        return v

    async def ping(self):
        return True

    async def get(self, k):
        v = self._live(k)
        return v[0] if v else None

    async def set(self, k, val, ttl=None):
        self.d[k] = (val, time.time() + ttl if ttl else None)

    async def incrby(self, k, n, ttl):
        v = self._live(k)
        total = (int(v[0]) if v else 0) + n
        self.d[k] = (max(0, total), v[1] if v else time.time() + ttl)
        return total

    async def incr(self, k, ttl):
        return await self.incrby(k, 1, ttl)

    async def delete(self, k):
        self.d.pop(k, None)

    async def decr(self, k):
        v = self._live(k)
        if v:
            self.d[k] = (max(0, int(v[0]) - 1), v[1])


# Atomic: add n, and make sure the key always has an expiry (a crash between two
# separate INCR and EXPIRE calls could otherwise leave a counter that never resets).
_INCRBY = """
local v = redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if v < 0 then redis.call('SET', KEYS[1], 0, 'KEEPTTL') return 0 end
return v
"""
# Decrement but never below zero.
_DECR = """
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
if v > 0 then return redis.call('DECR', KEYS[1]) end
return 0
"""


class RedisKV:
    def __init__(self, url: str) -> None:
        import redis.asyncio as redis

        self.r = redis.from_url(url, decode_responses=True)
        self._incrby = self.r.register_script(_INCRBY)
        self._decr = self.r.register_script(_DECR)

    async def ping(self):
        return await self.r.ping()

    async def get(self, k):
        return await self.r.get(k)

    async def set(self, k, val, ttl=None):
        await self.r.set(k, val, ex=ttl)

    async def incrby(self, k, n, ttl):
        return int(await self._incrby(keys=[k], args=[n, ttl]))

    async def incr(self, k, ttl):
        return await self.incrby(k, 1, ttl)

    async def decr(self, k):
        await self._decr(keys=[k])

    async def delete(self, k):
        await self.r.delete(k)


kv = RedisKV(settings.redis_url) if settings.redis_url else MemoryKV()
