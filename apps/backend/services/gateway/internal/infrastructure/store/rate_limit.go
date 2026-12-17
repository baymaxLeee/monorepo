package store

import (
	"context"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

var incrementRateLimit = redis.NewScript(`
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`)

func (s *Store) IncrementWindow(ctx context.Context, key string, start time.Time, window time.Duration) (int64, error) {
	redisKey := "gateway:rate-limit:" + strconv.FormatInt(start.UnixNano(), 10) + ":" + key
	return incrementRateLimit.Run(ctx, s.Redis, []string{redisKey}, window.Milliseconds()).Int64()
}
