package bootstrap

import (
	"log/slog"

	"github.com/redis/go-redis/v9"

	applicationprojectstatistics "github.com/example/monorepo/canvas/internal/application/projectstatistics"
	applicationprojectusage "github.com/example/monorepo/canvas/internal/application/projectusage"
	"github.com/example/monorepo/canvas/internal/infrastructure/aigateway"
	projectaccesspersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/projectaccess"
	projectstatisticspersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/projectstatistics"
	projectusagepersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/projectusage"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	providerclient "github.com/example/monorepo/canvas/internal/infrastructure/provider/client"
	modelcatalog "github.com/example/monorepo/canvas/internal/infrastructure/providercatalog"
)

type projectServices struct {
	memberAccess           *projectaccesspersistence.Checker
	projectStatistics      *applicationprojectstatistics.Service
	projectUsageRepository *projectusagepersistence.Repository
	projectUsageCalls      *applicationprojectusage.CallRecorder
	projectUsageFinalizer  *applicationprojectusage.Finalizer
	models                 *modelcatalog.Catalog
	providerClient         providerclient.Client
}

func buildProjectServices(
	db *persistencetransaction.Store,
	redisClient *redis.Client,
	conns *connections,
) projectServices {
	log := slog.Default()
	projectUsageRepository := projectusagepersistence.NewRepository(db)
	projectUsageCalls := applicationprojectusage.NewCallRecorder(projectUsageRepository, utcClock{})
	projectUsageFinalizer := applicationprojectusage.NewFinalizer(projectUsageRepository, utcClock{})
	providers := aigateway.New(conns.gateway)
	models := modelcatalog.New(providers)
	providerClient := providerclient.New(providers)
	projectStatistics := applicationprojectstatistics.NewService(
		projectstatisticspersistence.New(db), nil,
	)
	memberAccess := projectaccesspersistence.NewChecker(db, redisClient, log)
	return projectServices{
		memberAccess:           memberAccess,
		projectStatistics:      projectStatistics,
		projectUsageRepository: projectUsageRepository,
		projectUsageCalls:      projectUsageCalls,
		projectUsageFinalizer:  projectUsageFinalizer,
		models:                 models,
		providerClient:         providerClient,
	}
}
