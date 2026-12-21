package bootstrap

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	maturehttp "github.com/example/monorepo/canvas/internal/api/handler"
	mcpapi "github.com/example/monorepo/canvas/internal/api/mcp"
	"github.com/example/monorepo/canvas/internal/api/openapi"
	"github.com/example/monorepo/canvas/internal/application/assistant"
	applicationcanvas "github.com/example/monorepo/canvas/internal/application/canvas"
	applicationprojectaccess "github.com/example/monorepo/canvas/internal/application/projectaccess"
	applicationprojectusage "github.com/example/monorepo/canvas/internal/application/projectusage"
	applicationresourceassetgeneration "github.com/example/monorepo/canvas/internal/application/resourceassetgeneration"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
	"github.com/example/monorepo/inner-api-go/sessionhost"
)

func buildServer(
	cfg Config,
	db *persistencetransaction.Store,
	pool *pgxpool.Pool,
	redisClient *redis.Client,
	conns *connections,
	assetsMod assetModule,
	projects projectServices,
	graph graphModule,
	archives archivesModule,
	images imagesModule,
	generation generationModule,
	canvasMod canvasModule,
	resources resourcesModule,
	projectMod projectModule,
) http.Handler {
	projectUsageExporter := applicationprojectusage.NewExporter(projects.projectUsageRepository, assetsMod.artifacts, uuidGenerator{}, utcClock{})
	resourceDrafts := applicationresourceassetgeneration.NewDraftService(
		graph.resourceGenerationRepository, assetsMod.assetService, assetsMod.resourceRepository, db, assetsMod.assetService, utcClock{},
		applicationresourceassetgeneration.WithDraftAssetMaterializer(assetsMod.assetService),
	)
	assets := applicationcanvas.NewCanvasNodeAssetService(
		graph.nodeRepository, assetsMod.assetService, graph.nodeRepository,
		applicationcanvas.WithCanvasAssetCreation(graph.canvasRepository, assetsMod.assetService),
	)
	resourceGenerations := applicationresourceassetgeneration.NewService(
		resources.resourceService, resourceDrafts, images.imageEngine,
		applicationresourceassetgeneration.WithImageModelCatalog(projects.models),
		applicationresourceassetgeneration.WithUploadedReferenceReader(assetsMod.assetService),
	)
	nodeHandler := maturehttp.NewCanvasNodeHandler(canvasMod.nodes, assets, generation.generations, generation.textGenerations, canvasMod.storyboards)
	nodeHandler.SetStream(graph.canvasJournal)
	resourceHandler := maturehttp.NewResourceHandler(resources.resourceService, assetsMod.assetService, resourceGenerations)
	access := applicationprojectaccess.NewAuthorizer(applicationprojectaccess.GatewayPermissions{}, projects.memberAccess)
	nodeHandler.SetCanvasMetadata(canvasMod.canvasService)
	handler := openapi.NewRouter(
		maturehttp.NewProjectHandler(projectMod.projectService), maturehttp.NewProjectUsageHandler(projectUsageExporter), maturehttp.NewCanvasHandler(canvasMod.canvasService), nodeHandler, resourceHandler, maturehttp.NewAssetHandler(assetsMod.reviews, assetsMod.uploadIntents),
		maturehttp.NewCanvasArchiveHandler(archives.archiveService, archives.archiveMedia),
		func(ctx context.Context) error {
			return errors.Join(pool.Ping(ctx), redisClient.Ping(ctx).Err())
		},
		access,
	)
	serverMux := http.NewServeMux()
	host := sessionhost.Host{Runtime: sessionhost.NewClient("canvas", cfg.RuntimeServiceURL, cfg.InternalAPIToken), Capabilities: sessionhost.NewCapabilityResolver("canvas", conns.admin, conns.gateway, conns.iam, map[string]string{"knowledge": cfg.KnowledgeGrantKey, "canvas": cfg.CanvasGrantKey})}
	openapi.RegisterAssistant(serverMux, assistant.Service{Store: graph.canvasRepository, Access: access, Sessions: host, Capabilities: host.Capabilities}, host, cfg.RuntimeCallerToken)
	serverMux.Handle("/mcp", mcpapi.NewHandler(nodeHandler, access, cfg.RuntimeCallerToken, cfg.CanvasGrantKey))
	serverMux.Handle("/", handler)
	return serverMux
}
