package bootstrap

import (
	applicationasset "github.com/example/monorepo/canvas/internal/application/asset"
	applicationpackage "github.com/example/monorepo/canvas/internal/application/benefitpackage"
	applicationuploadintent "github.com/example/monorepo/canvas/internal/application/uploadintent"
	"github.com/example/monorepo/canvas/internal/infrastructure/admin"
	"github.com/example/monorepo/canvas/internal/infrastructure/artifact"
	coverimagestore "github.com/example/monorepo/canvas/internal/infrastructure/coverimage"
	assetpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/asset"
	assetclaimpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/assetclaim"
	benefitpackagepersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/benefitpackage"
	resourcepersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/resource"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/canvas/internal/infrastructure/storageclient"
)

type assetModule struct {
	assetService       *applicationasset.Service
	reviews            *applicationpackage.ReviewService
	uploadIntents      *applicationuploadintent.Service
	claimIntents       *assetclaimpersistence.Repository
	storageClient      *storageclient.Client
	artifacts          artifact.Service
	coverImages        *coverimagestore.Store
	resourceRepository *resourcepersistence.Repository
	reviewRepository   *benefitpackagepersistence.Repository
	adminDirectory     *admin.Directory
}

func buildAssets(
	cfg Config,
	db *persistencetransaction.Store,
	conns *connections,
	tasks tasksModule,
) assetModule {
	assetRepository := assetpersistence.NewRepository(db)
	reviewRepository := benefitpackagepersistence.NewRepository(db)
	resourceRepository := resourcepersistence.NewRepository(db)
	adminDirectory := admin.New(conns.admin)
	storageClient := storageclient.New(conns.storage)
	uploadIntents := applicationuploadintent.New(storageClient)
	claimIntents := assetclaimpersistence.NewRepository(db)
	artifacts := artifact.New(storageClient, cfg.PublicGatewayURL)
	coverImages := coverimagestore.New(storageClient, claimIntents, utcClock{}, cfg.PublicGatewayURL)
	reviewCleanup := applicationpackage.NewReviewCleanupService(reviewRepository, tasks.taskRepository, db, utcClock{})
	assetService := applicationasset.NewService(
		assetRepository, assetpersistence.NewOwnerResolver(db), artifacts, uuidGenerator{}, utcClock{},
		applicationasset.WithReferenceStore(assetRepository),
		applicationasset.WithReviewReader(reviewRepository),
		applicationasset.WithReviewCleanup(reviewCleanup, nil),
		applicationasset.WithStorageQuota(tasks.quotaService, db),
		applicationasset.WithClaimIntents(claimIntents, db),
		applicationasset.WithUploadIntents(uploadIntents),
	)
	reviews := applicationpackage.NewReviewService(
		reviewRepository, assetService, artifacts, resourceRepository, adminDirectory, tasks.taskRepository, db, uuidGenerator{}, utcClock{},
	)
	return assetModule{
		assetService:       assetService,
		reviews:            reviews,
		uploadIntents:      uploadIntents,
		claimIntents:       claimIntents,
		storageClient:      storageClient,
		artifacts:          artifacts,
		coverImages:        coverImages,
		resourceRepository: resourceRepository,
		reviewRepository:   reviewRepository,
		adminDirectory:     adminDirectory,
	}
}
