package rpcapi

import (
	"context"
	"encoding/json"
	"errors"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"

	"github.com/example/monorepo/admin/internal/application"
	adminv1 "github.com/example/monorepo/inner-api-go/gen/admin/v1"
	commonv1 "github.com/example/monorepo/inner-api-go/gen/common/v1"
	innerruntime "github.com/example/monorepo/inner-api-go/runtime"
)

type Server struct {
	adminv1.UnimplementedConfigurationServiceServer
	adminv1.UnimplementedBenefitPackageServiceServer
	Canvas   application.CanvasSettingsService
	Skills   *application.SkillService
	Benefits application.BenefitPackageService
}

func Register(server *grpc.Server, canvas application.CanvasSettingsService, skills *application.SkillService, benefits application.BenefitPackageService) {
	adapter := &Server{Canvas: canvas, Skills: skills, Benefits: benefits}
	adminv1.RegisterConfigurationServiceServer(server, adapter)
	adminv1.RegisterBenefitPackageServiceServer(server, adapter)
}

func Authorizer() innerruntime.Authorizer {
	methods := map[string]map[string]bool{
		"chat": {
			adminv1.ConfigurationService_ListSkills_FullMethodName:   true,
			adminv1.ConfigurationService_GetSkill_FullMethodName:     true,
			adminv1.ConfigurationService_GetSkillFile_FullMethodName: true,
		},
		"canvas": {
			adminv1.ConfigurationService_ListSkills_FullMethodName:                    true,
			adminv1.ConfigurationService_GetSkill_FullMethodName:                      true,
			adminv1.ConfigurationService_GetSkillFile_FullMethodName:                  true,
			adminv1.ConfigurationService_GetCanvasSettings_FullMethodName:             true,
			adminv1.BenefitPackageService_ListAvailableBenefitPackages_FullMethodName: true,
			adminv1.BenefitPackageService_ReserveReview_FullMethodName:                true,
			adminv1.BenefitPackageService_TransitionReview_FullMethodName:             true,
			adminv1.BenefitPackageService_BeginReviewCleanup_FullMethodName:           true,
			adminv1.BenefitPackageService_CompleteReviewCleanup_FullMethodName:        true,
			adminv1.BenefitPackageService_SubmitReviewedAsset_FullMethodName:          true,
			adminv1.BenefitPackageService_GetReviewedAsset_FullMethodName:             true,
			adminv1.BenefitPackageService_DeleteReviewedAsset_FullMethodName:          true,
		},
	}
	return innerruntime.AuthorizeFunc(func(caller, method string) bool { return methods[caller][method] })
}

func actor(value *commonv1.ActorContext) application.Actor {
	if value == nil {
		return application.Actor{}
	}
	return application.Actor{UserID: value.GetUserId(), TenantID: value.GetTenantId(), WorkspaceID: value.GetWorkspaceId()}
}

func scope(value *commonv1.ActorContext) (workspaceID, tenantID string, err error) {
	a := actor(value)
	if a.WorkspaceID == "" || a.TenantID == "" {
		return "", "", status.Error(codes.InvalidArgument, "actor workspace_id and tenant_id are required")
	}
	return a.WorkspaceID, a.TenantID, nil
}

func (s *Server) ListSkills(ctx context.Context, request *adminv1.ListSkillsRequest) (*adminv1.ListSkillsResponse, error) {
	if s.Skills == nil {
		return nil, status.Error(codes.Unavailable, "skill service is not configured")
	}
	a := actor(request.GetActor())
	if a.WorkspaceID == "" || a.TenantID == "" {
		return nil, status.Error(codes.InvalidArgument, "actor workspace_id and tenant_id are required")
	}
	values, err := s.Skills.List(ctx, a)
	if err != nil {
		return nil, rpcError(err)
	}
	result := make([]*adminv1.SkillSummary, 0, len(values))
	for _, value := range values {
		if !value.IsEnabled || value.Status != "published" {
			continue
		}
		result = append(result, &adminv1.SkillSummary{Id: value.ID, Name: value.Name, Description: value.Description})
	}
	return &adminv1.ListSkillsResponse{Skills: result}, nil
}

func (s *Server) GetSkill(ctx context.Context, request *adminv1.GetSkillRequest) (*adminv1.GetSkillResponse, error) {
	if s.Skills == nil {
		return nil, status.Error(codes.Unavailable, "skill service is not configured")
	}
	workspaceID, tenantID, err := scope(request.GetActor())
	if err != nil {
		return nil, err
	}
	value, err := s.Skills.Internal(ctx, request.GetSkillId(), workspaceID, tenantID)
	if err != nil {
		return nil, rpcError(err)
	}
	return &adminv1.GetSkillResponse{Skill: &adminv1.Skill{Id: value.ID, Name: value.Name, Description: value.Description, Body: value.Body, Files: value.Files}}, nil
}

func (s *Server) GetSkillFile(ctx context.Context, request *adminv1.GetSkillFileRequest) (*adminv1.GetSkillFileResponse, error) {
	if s.Skills == nil {
		return nil, status.Error(codes.Unavailable, "skill service is not configured")
	}
	workspaceID, tenantID, err := scope(request.GetActor())
	if err != nil {
		return nil, err
	}
	value, err := s.Skills.InternalFile(ctx, request.GetSkillId(), workspaceID, tenantID, request.GetPath())
	if err != nil {
		return nil, rpcError(err)
	}
	node := value.Node
	return &adminv1.GetSkillFileResponse{File: &adminv1.SkillFile{Path: value.Path, StorageKind: node.StorageKind, MimeType: node.MimeType, Content: node.Content, AssetId: node.AssetID, RevisionId: node.RevisionID, SizeBytes: node.SizeBytes, Sha256: node.SHA256, Url: value.URL}}, nil
}

func (s *Server) GetCanvasSettings(ctx context.Context, request *adminv1.GetCanvasSettingsRequest) (*adminv1.GetCanvasSettingsResponse, error) {
	workspaceID, tenantID, err := scope(request.GetActor())
	if err != nil {
		return nil, err
	}
	value, err := s.Canvas.Get(ctx, workspaceID, tenantID)
	if err != nil {
		return nil, rpcError(err)
	}
	var raw struct {
		Inference *selection `json:"inference"`
		Image     *selection `json:"image"`
		Video     *selection `json:"video"`
	}
	if err = json.Unmarshal(value.Defaults, &raw); err != nil {
		return nil, status.Error(codes.Internal, "stored canvas settings are invalid")
	}
	return &adminv1.GetCanvasSettingsResponse{Settings: &adminv1.CanvasSettings{Revision: int64(value.Revision), Defaults: &adminv1.CanvasDefaults{Inference: raw.Inference.proto(), Image: raw.Image.proto(), Video: raw.Video.proto()}}}, nil
}

type selection struct {
	ProviderID string         `json:"provider_id"`
	Parameters map[string]any `json:"parameters"`
}

func (value *selection) proto() *adminv1.CanvasModelSelection {
	if value == nil {
		return nil
	}
	parameters, _ := structpb.NewStruct(value.Parameters)
	return &adminv1.CanvasModelSelection{ProviderId: value.ProviderID, Parameters: parameters}
}

func rpcError(err error) error {
	var appError *application.Error
	if !errors.As(err, &appError) {
		return status.Error(codes.Internal, "internal server error")
	}
	if appError.Code == "plugin_configuration_changed" {
		return status.Error(codes.Aborted, appError.Message)
	}
	code := codes.Internal
	switch appError.Status {
	case 400:
		code = codes.InvalidArgument
	case 401:
		code = codes.Unauthenticated
	case 403:
		code = codes.PermissionDenied
	case 404:
		code = codes.NotFound
	case 409:
		code = codes.FailedPrecondition
	case 429:
		code = codes.ResourceExhausted
	}
	return status.Error(code, appError.Message)
}
