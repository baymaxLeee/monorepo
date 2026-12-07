import { zodResolver } from "@hookform/resolvers/zod";
import {
  type CreateModelProviderInput,
  createProvider,
  deleteProvider,
  type ModelProvider,
  type ModelProviderProviderKind,
  setDefaultProvider,
  testProvider,
  updateProvider,
} from "@repo/api/ai-gateway";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input,
  NumberInput,
  Muted,
  Page,
  PageActions,
  PageDescription,
  PageHeader,
  PageHeaderContent,
  PageTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";

import { useAdminIdentity } from "../../identity";
import { adminQueries, adminQueryKeys } from "../../queries/admin";
import { resolveChatTokenBudget } from "./provider-token-budgets";

const providerKindItems = [
  { value: "chat", label: "对话 (chat)" },
  { value: "image", label: "图片生成 (Seedream)" },
  { value: "video", label: "视频生成 (Seedance)" },
  { value: "embedding", label: "向量嵌入 (Embedding · RAG)" },
  { value: "rerank", label: "重排 (Rerank · RAG)" },
] as const;

const providerSchema = z
  .object({
    provider_kind: z.enum(["chat", "image", "video", "embedding", "rerank"]),
    responses_dialect: z.literal("ark_responses").nullable(),
    model: z.string().trim().min(1, "请输入模型名").max(128),
    base_url: z.string().trim().url("base_url 必须是合法 URL"),
    api_key: z.string().max(4096),
    pricing_currency: z.string().trim().length(3, "请输入三位币种代码"),
    unit_price_micros: z.number().int().min(0).max(2_147_483_647),
    context_window_k: z.number().min(1).max(2048).multipleOf(0.25).nullable(),
    max_output_tokens_k: z.number().min(0.25).max(1024).multipleOf(0.25).nullable(),
    supports_image_input: z.boolean(),
    is_default: z.boolean(),
    is_enabled: z.boolean(),
  })
  .refine(
    (value) =>
      value.provider_kind === "chat"
        ? value.context_window_k !== null &&
          value.max_output_tokens_k !== null &&
          value.max_output_tokens_k < value.context_window_k
        : value.context_window_k === null && value.max_output_tokens_k === null,
    {
      message: "仅对话模型需要 token budget，且最大输出必须小于上下文窗口",
      path: ["max_output_tokens_k"],
    },
  )
  .refine((value) => value.provider_kind === "chat" || !value.is_default, {
    message: "仅对话类型可设为 chat 默认模型",
    path: ["is_default"],
  })
  .refine((value) => (value.provider_kind === "chat") === (value.responses_dialect !== null), {
    message: "对话 Provider 统一使用火山 Ark Responses",
    path: ["responses_dialect"],
  })
  .refine((value) => !["image", "video"].includes(value.provider_kind) || value.unit_price_micros > 0, {
    message: "图片和视频 Provider 必须配置大于 0 的生成单价",
    path: ["unit_price_micros"],
  });

type ProviderValues = z.infer<typeof providerSchema>;

const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

const kindPresets: Record<ModelProviderProviderKind, Pick<ProviderValues, "base_url" | "model">> = {
  chat: {
    base_url: ARK_BASE_URL,
    model: "deepseek-v4-1-flash-261017",
  },
  image: {
    base_url: ARK_BASE_URL,
    model: "doubao-seedream-5-5-261028",
  },
  video: {
    base_url: ARK_BASE_URL,
    model: "doubao-seedance-2-5-260628",
  },
  embedding: {
    base_url: ARK_BASE_URL,
    model: "doubao-embedding-vision-251215",
  },
  rerank: {
    base_url: ARK_BASE_URL,
    model: "doubao-rerank",
  },
};

const kindLabels: Record<ModelProviderProviderKind, string> = {
  chat: "对话",
  image: "图片生成",
  video: "视频生成",
  embedding: "向量嵌入",
  rerank: "重排",
};

const chatTokenBudget = resolveChatTokenBudget(kindPresets.chat.model);

const defaults: ProviderValues = {
  provider_kind: "chat",
  responses_dialect: "ark_responses",
  model: kindPresets.chat.model,
  base_url: kindPresets.chat.base_url,
  api_key: "",
  pricing_currency: "CNY",
  unit_price_micros: 0,
  context_window_k: chatTokenBudget.context_window_k,
  max_output_tokens_k: chatTokenBudget.max_output_tokens_k,
  supports_image_input: false,
  is_default: false,
  is_enabled: true,
};

function resolveIsDefault(providerKind: ModelProviderProviderKind, isDefault: boolean): boolean {
  return providerKind === "chat" && isDefault;
}

function statusBadge(item: ModelProvider) {
  if (!item.is_enabled) {
    return <Badge variant="secondary">停用</Badge>;
  }
  if (item.is_default) {
    return <Badge>默认</Badge>;
  }
  return <Badge variant="outline">启用</Badge>;
}

export function ProvidersPage() {
  const { isSuperAdmin } = useAdminIdentity();
  const [editing, setEditing] = useState<ModelProvider | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const queryClient = useQueryClient();
  const providersQuery = useQuery(adminQueries.providers());
  const providers = providersQuery.data;
  const refreshProviders = () => queryClient.invalidateQueries({ queryKey: adminQueryKeys.providers });
  const createMutation = useMutation({
    mutationFn: (values: CreateModelProviderInput) => createProvider(values),
    onSuccess: refreshProviders,
  });
  const updateMutation = useMutation({
    mutationFn: ({ id, values }: { id: string; values: Parameters<typeof updateProvider>[1] }) =>
      updateProvider(id, values),
    onSuccess: refreshProviders,
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteProvider(id),
    onSuccess: refreshProviders,
  });
  const defaultMutation = useMutation({
    mutationFn: (id: string) => setDefaultProvider(id),
    onSuccess: refreshProviders,
  });
  const testMutation = useMutation({
    mutationFn: async (provider: ModelProvider) => ({ provider, result: await testProvider(provider.id, {}) }),
  });
  const testResult = testMutation.data ?? null;
  const testingId = testMutation.isPending ? testMutation.variables?.id : undefined;

  const form = useForm<ProviderValues>({
    resolver: zodResolver(providerSchema as never),
    defaultValues: defaults,
  });

  function openCreate() {
    setEditing(null);
    form.reset(defaults);
    setCreateOpen(true);
  }

  function openEdit(provider: ModelProvider) {
    setCreateOpen(false);
    setEditing(provider);
    form.reset({
      provider_kind: provider.provider_kind ?? "chat",
      responses_dialect: (provider.provider_kind ?? "chat") === "chat" ? "ark_responses" : null,
      model: provider.model,
      base_url: provider.base_url,
      api_key: "",
      pricing_currency: provider.pricing?.currency ?? "CNY",
      unit_price_micros: provider.pricing?.unit_price_micros ?? 0,
      context_window_k: provider.context_window_k,
      max_output_tokens_k: provider.max_output_tokens_k,
      supports_image_input: provider.supports_image_input ?? false,
      is_default: provider.is_default,
      is_enabled: provider.is_enabled,
    });
  }

  async function save(values: ProviderValues) {
    try {
      const pricing =
        values.provider_kind === "image" || values.provider_kind === "video"
          ? {
              currency: values.pricing_currency.toUpperCase(),
              unit: values.provider_kind === "image" ? ("generated_item" as const) : ("generated_second" as const),
              unit_price_micros: values.unit_price_micros,
            }
          : null;
      if (editing) {
        const patch: Parameters<typeof updateProvider>[1] = {
          provider_kind: values.provider_kind,
          responses_dialect: values.provider_kind === "chat" ? "ark_responses" : null,
          model: values.model,
          base_url: values.base_url,
          pricing,
          context_window_k: values.context_window_k,
          max_output_tokens_k: values.max_output_tokens_k,
          supports_image_input: values.supports_image_input,
          is_default: resolveIsDefault(values.provider_kind, values.is_default),
          is_enabled: values.is_enabled,
        };
        if (values.api_key.trim()) {
          patch.api_key = values.api_key.trim();
        }
        await updateMutation.mutateAsync({ id: editing.id, values: patch });
        toast.add({ type: "success", title: "模型已更新" });
        setEditing(null);
      } else {
        if (!values.api_key.trim()) {
          form.setError("api_key", { message: "新建时必须填入 API Key" });
          return;
        }
        const payload: CreateModelProviderInput = {
          provider_kind: values.provider_kind,
          responses_dialect: values.provider_kind === "chat" ? "ark_responses" : null,
          model: values.model,
          base_url: values.base_url,
          api_key: values.api_key.trim(),
          pricing,
          context_window_k: values.context_window_k,
          max_output_tokens_k: values.max_output_tokens_k,
          supports_image_input: values.supports_image_input,
          is_default: resolveIsDefault(values.provider_kind, values.is_default),
          is_enabled: values.is_enabled,
        };
        await createMutation.mutateAsync(payload);
        toast.add({ type: "success", title: "模型已创建" });
        setCreateOpen(false);
      }
      form.reset(defaults);
    } catch {}
  }

  async function remove(provider: ModelProvider) {
    if (!window.confirm(`确认删除「${provider.model}」？`)) {
      return;
    }
    try {
      await deleteMutation.mutateAsync(provider.id);
      toast.add({ type: "success", title: "已删除" });
    } catch {}
  }

  async function markDefault(provider: ModelProvider) {
    try {
      await defaultMutation.mutateAsync(provider.id);
      toast.add({ type: "success", title: `「${provider.model}」已设为默认` });
    } catch {}
  }

  async function runTest(provider: ModelProvider) {
    testMutation.reset();
    try {
      const { result } = await testMutation.mutateAsync(provider);
      if (result.ok) {
        toast.add({ type: "success", title: `连通成功（${result.latency_ms ?? "?"} ms）` });
      } else {
        toast.add({ type: "error", title: `连通失败：${result.error ?? "unknown"}` });
      }
    } catch {}
  }

  return (
    <Page>
      <PageHeader>
        <PageHeaderContent>
          <PageTitle>模型管理</PageTitle>
          <PageDescription>
            配置 OpenAI 兼容 Provider：对话（DeepSeek / OpenAI）、图片（火山 Seedream）、视频（火山 Seedance）。API Key
            在 AI Gateway 内加密存储；仅「对话」类型可作 chat 默认模型。
          </PageDescription>
        </PageHeaderContent>
        <PageActions>
          <Button variant="outline" onClick={() => providersQuery.refetch()} disabled={providersQuery.isFetching}>
            刷新
          </Button>
          {isSuperAdmin ? <Button onClick={openCreate}>新增模型</Button> : null}
        </PageActions>
      </PageHeader>
      {!isSuperAdmin ? (
        <Alert>
          <AlertTitle>只读目录</AlertTitle>
          <AlertDescription>
            所有用户都可以查看模型；只有平台 super_admin 可以新增、编辑或测试 Provider。
          </AlertDescription>
        </Alert>
      ) : null}
      {providersQuery.error && (
        <Alert variant="destructive">
          <AlertTitle>请求失败</AlertTitle>
          <AlertDescription>{getErrorMessage(providersQuery.error)}</AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>全部 Provider</CardTitle>
          <CardDescription>
            {providersQuery.isPending ? "加载中…" : providers ? `共 ${providers.length} 条` : "暂无数据"}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {providersQuery.isPending ? (
            <div className="space-y-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : providers && providers.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>类型</TableHead>
                  <TableHead>模型</TableHead>
                  <TableHead>Base URL</TableHead>
                  <TableHead>API Key</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>更新时间</TableHead>
                  {isSuperAdmin ? <TableHead className="text-right">操作</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {providers.map((provider) => (
                  <TableRow key={provider.id}>
                    <TableCell>
                      <Badge variant="outline">{kindLabels[provider.provider_kind ?? "chat"]}</Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{provider.model}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{provider.base_url}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{provider.api_key_masked}</TableCell>
                    <TableCell>{statusBadge(provider)}</TableCell>
                    <TableCell className="text-muted-foreground">
                      {new Date(provider.updated_at).toLocaleString()}
                    </TableCell>
                    {isSuperAdmin ? (
                      <TableCell className="space-x-1 text-right">
                        <Button
                          variant="link"
                          size="sm"
                          onClick={() => runTest(provider)}
                          disabled={testingId === provider.id}
                        >
                          {testingId === provider.id ? "测试中…" : "测试"}
                        </Button>
                        {!provider.is_default &&
                          provider.is_enabled &&
                          (provider.provider_kind ?? "chat") === "chat" && (
                            <Button variant="link" size="sm" onClick={() => markDefault(provider)}>
                              设默认
                            </Button>
                          )}
                        <Button variant="link" size="sm" onClick={() => openEdit(provider)}>
                          编辑
                        </Button>
                        <Button variant="link" size="sm" onClick={() => remove(provider)}>
                          删除
                        </Button>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <Muted>
              {isSuperAdmin
                ? "还没有任何模型 Provider。点击「新增模型」配置你的第一个 OpenAI 兼容端点。"
                : "还没有任何可用的模型 Provider。"}
            </Muted>
          )}
        </CardContent>
      </Card>
      {isSuperAdmin ? (
        <ProviderFormDialog
          open={createOpen || Boolean(editing)}
          title={editing ? "编辑模型 Provider" : "新增模型 Provider"}
          isEditing={Boolean(editing)}
          form={form}
          onOpenChange={(open) => {
            if (!open) {
              setCreateOpen(false);
              setEditing(null);
              form.reset(defaults);
            }
          }}
          onSubmit={save}
        />
      ) : null}
      <Dialog open={isSuperAdmin && Boolean(testResult)} onOpenChange={(open) => !open && testMutation.reset()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {testResult?.provider.model}{" "}
              {testResult?.result.ok ? (
                <Badge className="ml-2">OK</Badge>
              ) : (
                <Badge variant="destructive" className="ml-2">
                  FAIL
                </Badge>
              )}
            </DialogTitle>
            <DialogDescription>连通性测试结果</DialogDescription>
          </DialogHeader>
          <div>
            {testResult && (
              <div className="space-y-2 text-sm">
                {testResult.result.ok ? (
                  <>
                    <p>
                      延迟：
                      <span className="font-mono">{testResult.result.latency_ms ?? "?"} ms</span>
                    </p>
                    {testResult.result.sample && (
                      <p>
                        {(testResult.provider.provider_kind ?? "chat") === "chat"
                          ? "首条回复："
                          : (testResult.provider.provider_kind ?? "chat") === "image"
                            ? "结果 URL："
                            : "验证结果："}
                        {(testResult.provider.provider_kind ?? "chat") !== "chat" &&
                        /^https?:\/\//.test(testResult.result.sample) ? (
                          <a
                            href={testResult.result.sample}
                            target="_blank"
                            rel="noreferrer"
                            className="ml-1 font-mono text-xs text-primary underline"
                          >
                            {testResult.result.sample}
                          </a>
                        ) : (
                          <code className="rounded bg-muted px-1 py-0.5">{testResult.result.sample}</code>
                        )}
                      </p>
                    )}
                  </>
                ) : (
                  <pre className="whitespace-pre-wrap rounded bg-muted p-2 text-xs">{testResult.result.error}</pre>
                )}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </Page>
  );
}

function ProviderFormDialog({
  form,
  isEditing,
  onOpenChange,
  onSubmit,
  open,
  title,
}: {
  form: ReturnType<typeof useForm<ProviderValues>>;
  isEditing: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (values: ProviderValues) => void;
  open: boolean;
  title: string;
}) {
  const providerKind = useWatch({
    control: form.control,
    name: "provider_kind",
  });

  function applyKindPreset(kind: ModelProviderProviderKind) {
    const preset = kindPresets[kind];
    form.setValue("base_url", preset.base_url);
    form.setValue("model", preset.model);
    if (kind === "chat") {
      const budget = resolveChatTokenBudget(preset.model);
      form.setValue("context_window_k", budget.context_window_k);
      form.setValue("max_output_tokens_k", budget.max_output_tokens_k);
    } else {
      form.setValue("is_default", false);
      form.setValue("context_window_k", null);
      form.setValue("max_output_tokens_k", null);
    }
  }

  function applyChatTokenBudgetForModel(model: string) {
    if (providerKind !== "chat") {
      return;
    }
    const budget = resolveChatTokenBudget(model);
    form.setValue("context_window_k", budget.context_window_k);
    form.setValue("max_output_tokens_k", budget.max_output_tokens_k);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {
              "所有模型统一从火山 Ark 接入；base_url 为 API 前缀（https://ark.cn-beijing.volces.com/api/v3）。图片和视频测试只验证 Ark API 鉴权与链路，不调用模型、不创建生成任务。"
            }
          </DialogDescription>
        </DialogHeader>
        <div>
          <form id="provider-form" onSubmit={form.handleSubmit(onSubmit)}>
            <FieldGroup>
              <Controller
                control={form.control}
                name="provider_kind"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name}>类型</FieldLabel>
                    <Select
                      items={providerKindItems}
                      name={field.name}
                      value={field.value}
                      onValueChange={(value) => {
                        if (value === null) return;
                        field.onChange(value);
                        if (value !== "chat") {
                          form.setValue("is_default", false);
                          form.setValue("responses_dialect", null);
                          form.setValue("context_window_k", null);
                          form.setValue("max_output_tokens_k", null);
                        } else if (form.getValues("responses_dialect") === null) {
                          form.setValue("responses_dialect", "ark_responses");
                          const budget = resolveChatTokenBudget(form.getValues("model"));
                          form.setValue("context_window_k", budget.context_window_k);
                          form.setValue("max_output_tokens_k", budget.max_output_tokens_k);
                        }
                        if (!isEditing) {
                          applyKindPreset(value);
                        }
                      }}
                    >
                      <SelectTrigger id={field.name} aria-invalid={fieldState.invalid}>
                        <SelectValue placeholder="选择 Provider 类型" />
                      </SelectTrigger>
                      <SelectContent>
                        {providerKindItems.map(({ value, label }) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldError errors={[form.formState.errors.provider_kind]} />
                  </Field>
                )}
              />
              <Controller
                control={form.control}
                name="model"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name}>模型 (model)</FieldLabel>
                    <Input
                      id={field.name}
                      aria-invalid={fieldState.invalid}
                      {...field}
                      onBlur={(event) => {
                        field.onBlur();
                        if (!isEditing) {
                          applyChatTokenBudgetForModel(event.target.value);
                        }
                      }}
                      placeholder={
                        providerKind === "image"
                          ? "doubao-seedream-5-5-261028"
                          : providerKind === "video"
                            ? "doubao-seedance-2-5-260628"
                            : "deepseek-v4-1-flash-261017 / glm-5-4-261123 / doubao-seed-evolving"
                      }
                    />
                    <FieldError errors={[form.formState.errors.model]} />
                  </Field>
                )}
              />
              <Controller
                control={form.control}
                name="base_url"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name}>Base URL</FieldLabel>
                    <Input
                      id={field.name}
                      aria-invalid={fieldState.invalid}
                      {...field}
                      placeholder={providerKind === "chat" ? "https://api.deepseek.com" : ARK_BASE_URL}
                    />
                    <FieldError errors={[form.formState.errors.base_url]} />
                  </Field>
                )}
              />
              <Controller
                control={form.control}
                name="api_key"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name}>
                      API Key{" "}
                      {isEditing && (
                        <span className="text-xs font-normal text-muted-foreground">（留空 = 保留原 key）</span>
                      )}
                    </FieldLabel>
                    <Input
                      id={field.name}
                      aria-invalid={fieldState.invalid}
                      {...field}
                      type="password"
                      autoComplete="off"
                      placeholder={isEditing ? "保持不变请留空" : "sk-..."}
                    />
                    <FieldError errors={[form.formState.errors.api_key]} />
                  </Field>
                )}
              />
              {providerKind === "image" || providerKind === "video" ? (
                <div className="grid grid-cols-2 gap-3">
                  <Controller
                    control={form.control}
                    name="pricing_currency"
                    render={({ field, fieldState }) => (
                      <Field data-invalid={fieldState.invalid}>
                        <FieldLabel htmlFor={field.name}>计费币种</FieldLabel>
                        <Input
                          id={field.name}
                          aria-invalid={fieldState.invalid}
                          {...field}
                          maxLength={3}
                          placeholder="CNY"
                        />
                        <FieldError errors={[form.formState.errors.pricing_currency]} />
                      </Field>
                    )}
                  />
                  <Controller
                    control={form.control}
                    name="unit_price_micros"
                    render={({ field, fieldState }) => (
                      <Field data-invalid={fieldState.invalid}>
                        <FieldLabel htmlFor={field.name}>
                          {providerKind === "image" ? "每张图片单价（微单位）" : "每生成秒单价（微单位）"}
                        </FieldLabel>
                        <NumberInput
                          id={field.name}
                          name={field.name}
                          value={Number.isFinite(field.value) ? field.value : null}
                          onValueChange={(value) => field.onChange(value ?? Number.NaN)}
                          inputProps={{ ref: field.ref, onBlur: field.onBlur, "aria-invalid": fieldState.invalid }}
                          min={1}
                        />
                        <Muted className="text-xs">1,000,000 微单位 = 1.00 币种单位</Muted>
                        <FieldError errors={[form.formState.errors.unit_price_micros]} />
                      </Field>
                    )}
                  />
                </div>
              ) : null}
              {providerKind === "chat" ? (
                <div className="grid grid-cols-2 gap-3">
                  <Controller
                    control={form.control}
                    name="context_window_k"
                    render={({ field, fieldState }) => (
                      <Field data-invalid={fieldState.invalid}>
                        <FieldLabel htmlFor={field.name}>Context window (K tokens)</FieldLabel>
                        <NumberInput
                          id={field.name}
                          name={field.name}
                          value={Number.isFinite(field.value) ? field.value : null}
                          onValueChange={(value) => field.onChange(value ?? Number.NaN)}
                          inputProps={{ ref: field.ref, onBlur: field.onBlur, "aria-invalid": fieldState.invalid }}
                          min={1}
                          max={2048}
                          step={0.25}
                        />
                        <FieldError errors={[form.formState.errors.context_window_k]} />
                      </Field>
                    )}
                  />
                  <Controller
                    control={form.control}
                    name="max_output_tokens_k"
                    render={({ field, fieldState }) => (
                      <Field data-invalid={fieldState.invalid}>
                        <FieldLabel htmlFor={field.name}>Max output (K tokens)</FieldLabel>
                        <NumberInput
                          id={field.name}
                          name={field.name}
                          value={Number.isFinite(field.value) ? field.value : null}
                          onValueChange={(value) => field.onChange(value ?? Number.NaN)}
                          inputProps={{ ref: field.ref, onBlur: field.onBlur, "aria-invalid": fieldState.invalid }}
                          min={0.25}
                          max={1024}
                          step={0.25}
                        />
                        <FieldError errors={[form.formState.errors.max_output_tokens_k]} />
                      </Field>
                    )}
                  />
                </div>
              ) : null}
              {providerKind === "chat" ? (
                <Muted className="text-xs">统一按 1K = 1024 tokens 配置，支持 0.25K 步进。</Muted>
              ) : null}
              {providerKind === "chat" && (
                <Controller
                  control={form.control}
                  name="supports_image_input"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name} className="flex items-center gap-2">
                        <Switch
                          id={field.name}
                          name={field.name}
                          aria-invalid={fieldState.invalid}
                          checked={field.value}
                          onCheckedChange={field.onChange}
                        />
                        支持图片输入（多模态视觉）
                        <span className="text-xs font-normal text-muted-foreground">
                          关闭时上传图片自动降级为文本引用
                        </span>
                      </FieldLabel>
                    </Field>
                  )}
                />
              )}
              {providerKind === "chat" && (
                <Controller
                  control={form.control}
                  name="is_default"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={field.name} className="flex items-center gap-2">
                        <Switch
                          id={field.name}
                          name={field.name}
                          aria-invalid={fieldState.invalid}
                          checked={field.value}
                          onCheckedChange={field.onChange}
                        />
                        设为默认对话模型
                      </FieldLabel>
                      <FieldError errors={[form.formState.errors.is_default]} />
                    </Field>
                  )}
                />
              )}
              <Controller
                control={form.control}
                name="is_enabled"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={field.name} className="flex items-center gap-2">
                      <Switch
                        id={field.name}
                        name={field.name}
                        aria-invalid={fieldState.invalid}
                        checked={field.value}
                        onCheckedChange={field.onChange}
                      />
                      启用
                    </FieldLabel>
                  </Field>
                )}
              />
            </FieldGroup>
          </form>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form="provider-form" disabled={form.formState.isSubmitting}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
