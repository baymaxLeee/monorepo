package admin

import (
	adminv1 "github.com/example/monorepo/inner-api-go/gen/admin/v1"
	commonv1 "github.com/example/monorepo/inner-api-go/gen/common/v1"
	"google.golang.org/grpc"
)

type Directory struct {
	settings adminv1.ConfigurationServiceClient
	benefits adminv1.BenefitPackageServiceClient
}

func New(connection grpc.ClientConnInterface) *Directory {
	return &Directory{
		settings: adminv1.NewConfigurationServiceClient(connection),
		benefits: adminv1.NewBenefitPackageServiceClient(connection),
	}
}

func actor(tenantID, workspaceID string) *commonv1.ActorContext {
	return &commonv1.ActorContext{TenantId: tenantID, WorkspaceId: workspaceID}
}
