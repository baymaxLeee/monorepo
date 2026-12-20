package bootstrap

import (
	"context"
	"errors"
	"time"

	"google.golang.org/grpc"

	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
)

type connections struct{ admin, gateway, storage, iam *grpc.ClientConn }

func (c *connections) Close() error {
	return errors.Join(c.iam.Close(), c.storage.Close(), c.gateway.Close(), c.admin.Close())
}

func connectRPC(ctx context.Context, cfg Config) (_ *connections, err error) {
	adminConnection, err := innerruntime.DialContext(ctx, cfg.AdminRPCTarget, innerruntime.ClientOptions{Caller: "canvas", Token: cfg.InternalAPIToken, DefaultTimeout: 15 * time.Second})
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = adminConnection.Close()
		}
	}()
	gateway, err := innerruntime.DialContext(ctx, cfg.AIGatewayRPCTarget, innerruntime.ClientOptions{Caller: "canvas", Token: cfg.InternalAPIToken, DefaultTimeout: 15 * time.Second})
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = gateway.Close()
		}
	}()
	storage, err := innerruntime.DialContext(ctx, cfg.StorageRPCTarget, innerruntime.ClientOptions{Caller: "canvas", Token: cfg.InternalAPIToken, DefaultTimeout: 5 * time.Minute})
	if err != nil {
		return nil, err
	}
	iam, err := innerruntime.DialContext(ctx, cfg.IAMRPCTarget, innerruntime.ClientOptions{Caller: "canvas", Token: cfg.InternalAPIToken, DefaultTimeout: 15 * time.Second})
	if err != nil {
		_ = storage.Close()
		return nil, err
	}
	return &connections{admin: adminConnection, gateway: gateway, storage: storage, iam: iam}, nil
}
