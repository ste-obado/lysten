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

    async def get(self, k):
        v = self._live(k)
        return v[0] if v else None

    async def set(self, k, val, ttl=None):
        self.d[k] = (val, time.time() + ttl if ttl else None)

    async def incr(self, k, ttl):
        v = self._live(k)
        n = (int(v[0]) if v else 0) + 1
        self.d[k] = (n, v[1] if v else time.time() + ttl)
        return n

    async def delete(self, k):
        self.d.pop(k, None)

    async def decr(self, k):
        v = self._live(k)
        if v:
            self.d[k] = (max(0, int(v[0]) - 1), v[1])


class RedisKV:
    def __init__(self, url: str) -> None:
        import redis.asyncio as redis

        self.r = redis.from_url(url, decode_responses=True)

    async def get(self, k):
        return await self.r.get(k)

    async def set(self, k, val, ttl=None):
        await self.r.set(k, val, ex=ttl)

    async def incr(self, k, ttl):
        n = await self.r.incr(k)
        if n == 1:
            await self.r.expire(k, ttl)
        return n

    async def decr(self, k):
        await self.r.decr(k)

    async def delete(self, k):
        await self.r.delete(k)


kv = RedisKV(settings.redis_url) if settings.redis_url else MemoryKV()
