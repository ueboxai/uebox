#include "UAL_CodexHandoff.h"

#include "ContentBrowserMenuContexts.h"
#include "Dom/JsonObject.h"
#include "EdGraph/EdGraph.h"
#include "EdGraph/EdGraphNode.h"
#include "EdGraph/EdGraphSchema.h"
#include "EdGraphToken.h"
#include "Editor.h"
#include "Engine/Blueprint.h"
#include "Engine/Selection.h"
#include "Engine/World.h"
#include "Framework/Application/IInputProcessor.h"
#include "Framework/Application/SlateApplication.h"
#include "Framework/MultiBox/MultiBoxBuilder.h"
#include "GameFramework/Actor.h"
#include "GenericPlatform/GenericPlatformHttp.h"
#include "GraphEditor.h"
#include "IMaterialEditor.h"
#include "Internationalization/Culture.h"
#include "MaterialGraph/MaterialGraph.h"
#include "MaterialGraph/MaterialGraphNode.h"
#include "Materials/Material.h"
#include "Materials/MaterialExpression.h"
#include "Materials/MaterialFunctionInterface.h"
#include "Misc/AutomationTest.h"
#include "Misc/MessageDialog.h"
#include "Subsystems/AssetEditorSubsystem.h"
#include "Runtime/Launch/Resources/Version.h"
#include "ToolMenus.h"

// SMessageLogListing is a private MessageLog header before 5.3, so the
// Compiler Results context entry is only available from 5.3 on.
#define UAL_COMPILER_RESULTS_MENU (ENGINE_MAJOR_VERSION > 5 || ENGINE_MINOR_VERSION >= 3)
#if UAL_COMPILER_RESULTS_MENU
#include "UserInterface/SMessageLogListing.h"
#endif

namespace UAL_CodexHandoff
{
using FSnapshot = TSharedRef<FJsonObject>;
static TArray<FSnapshot> Recent;
static constexpr int32 MaxItems = 50;
static constexpr int32 MaxSnapshots = 32;

static bool IsChinese()
{
	return FInternationalization::Get().GetCurrentLanguage()->GetName().StartsWith(TEXT("zh"));
}

static FText Label()
{
	return FText::FromString(IsChinese() ? TEXT("交给 Codex") : TEXT("Send to Codex"));
}

static FText Tooltip()
{
	return FText::FromString(IsChinese()
		? TEXT("在 Codex 打开此工程并预填选区，补充需求后发送。首次使用请在虚幻盒子设置 → MCP 中一键配置 Codex。")
		: TEXT("Open this project and selection in Codex. Add your request and send. First use: set up Codex in Unreal Box Settings → MCP."));
}

TSharedPtr<FJsonObject> FindSnapshot(const FString& Id)
{
	const FSnapshot* Found = Recent.FindByPredicate([&Id](const FSnapshot& Entry)
	{
		return Entry->GetStringField(TEXT("handoff_id")) == Id;
	});
	return Found ? TSharedPtr<FJsonObject>(*Found) : nullptr;
}

// Freeze plain values when the menu opens. Never serialize editor objects or diagnostic
// text into the URL. A local plugin call in the bound project retrieves the details.
struct FCapture
{
	FSnapshot Data = MakeShared<FJsonObject>();
	TArray<TSharedPtr<FJsonValue>> Items;
	int32 Total = 0;

	explicit FCapture(const TCHAR* Kind)
	{
		Data->SetStringField(TEXT("kind"), Kind);
		Data->SetStringField(TEXT("project"), FPaths::ConvertRelativePathToFull(FPaths::GetProjectFilePath()));
		Data->SetStringField(TEXT("captured_at"), FDateTime::UtcNow().ToIso8601());
		if (const UWorld* World = GEditor->GetEditorWorldContext().World())
		{
			Data->SetStringField(TEXT("map"), World->GetPathName());
		}
	}

	TSharedPtr<FJsonObject> Add()
	{
		if (++Total > MaxItems)
		{
			return nullptr;
		}
		FSnapshot Item = MakeShared<FJsonObject>();
		Items.Add(MakeShared<FJsonValueObject>(Item));
		return Item;
	}

	FSnapshot Finish()
	{
		Data->SetNumberField(TEXT("total"), Total);
		Data->SetBoolField(TEXT("truncated"), Total > Items.Num());
		Data->SetArrayField(TEXT("items"), MoveTemp(Items));
		return Data;
	}
};

static FString MakeLink(const FSnapshot& Data, const FString& Intent = FString())
{
	const FString Id = FGuid::NewGuid().ToString(EGuidFormats::Digits);
	const FSnapshot Snapshot = MakeShared<FJsonObject>(*Data);
	Snapshot->SetStringField(TEXT("handoff_id"), Id);
	if (Recent.Num() >= MaxSnapshots)
	{
		Recent.RemoveAt(0);
	}
	Recent.Add(Snapshot);

	FString ProjectDir = FPaths::GetPath(Data->GetStringField(TEXT("project")));
	FPaths::MakePlatformFilename(ProjectDir);
	const FString Tool = FString::Printf(TEXT("ue_get_selection({\"handoff_id\":\"%s\"})"), *Id);
	FString Kind = Data->GetStringField(TEXT("kind"));
	if (IsChinese())
	{
		if (Kind == TEXT("Material")) Kind = TEXT("材质");
		else if (Kind == TEXT("Material node")) Kind = TEXT("材质节点");
		else if (Kind == TEXT("Blueprint node")) Kind = TEXT("蓝图节点");
		else if (Kind == TEXT("Compiler diagnostics")) Kind = TEXT("编译诊断");
	}
	const int32 Count = Data->GetIntegerField(TEXT("total"));
	const FString Request = IsChinese()
		? FString::Printf(TEXT("请在当前工程用 %s 读取我在 UE 右键选中的 %s（%d 项）。如无其他要求，先分析并给出建议。\n"), *Tool, *Kind, Count)
		: FString::Printf(TEXT("Use %s in this project to inspect my UE selection (%s, %d). Unless otherwise requested, analyze and suggest next steps.\n"), *Tool, *Kind, Count);
	const FString Prompt = TEXT("[@Unreal Box](plugin://uebox@unreal-box-local) ") + Request + Intent;
	return TEXT("codex://new?path=") + FGenericPlatformHttp::UrlEncode(ProjectDir)
		+ TEXT("&prompt=") + FGenericPlatformHttp::UrlEncode(Prompt);
}

static FUIAction Action(const FSnapshot& Data, const FString& Intent = FString())
{
	return FUIAction(FExecuteAction::CreateLambda([Data, Intent]()
	{
		FString Error;
		FPlatformProcess::LaunchURL(*MakeLink(Data, Intent), nullptr, &Error);
		if (!Error.IsEmpty())
		{
			FMessageDialog::Open(EAppMsgType::Ok, FText::FromString(IsChinese()
				? TEXT("无法打开 Codex。请先安装桌面应用，并在虚幻盒子设置 → MCP 中一键配置 Codex。")
				: TEXT("Could not open Codex. Install the desktop app and set up Codex in Unreal Box Settings → MCP.")));
		}
	}));
}

static FString FixRequest()
{
	return IsChinese() ? TEXT("先复现问题，只修复选区相关错误，验证后展示改动和恢复状态。")
		: TEXT("Reproduce the problem, fix only related errors, verify and show changes and restore status.");
}

static void AddEntry(UToolMenu* Menu, FCapture& Capture)
{
	if (Capture.Total > 0)
	{
		const FSnapshot Data = Capture.Finish();
		auto& Section = Menu->FindOrAddSection(TEXT("UnrealBox"));
		Section.AddMenuEntry(TEXT("UALSendToCodex"), Label(), Tooltip(), FSlateIcon(), Action(Data));
		Section.AddSubMenu(TEXT("UALCodexActions"), FText::FromString(IsChinese() ? TEXT("Codex 快捷操作") : TEXT("Codex actions")),
			Tooltip(), FNewToolMenuDelegate::CreateLambda([Data](UToolMenu* Sub)
			{
				auto& Actions = Sub->FindOrAddSection(TEXT("UnrealBox"));
				auto Add = [&Actions, Data](const TCHAR* Name, const TCHAR* Title, const FString& Prompt)
				{
					Actions.AddMenuEntry(Name, FText::FromString(Title), FText::FromString(Prompt), FSlateIcon(), Action(Data, Prompt));
				};
				const bool Zh = IsChinese();
				Add(TEXT("Explain"), Zh ? TEXT("解释选区") : TEXT("Explain selection"),
					Zh ? TEXT("解释选区的用途、相关逻辑和依赖，不修改工程。") : TEXT("Explain the selection, logic and dependencies without editing."));
				Add(TEXT("Fix"), Zh ? TEXT("修复并验证") : TEXT("Fix and verify"), FixRequest());
				Add(TEXT("Optimize"), Zh ? TEXT("检查优化空间") : TEXT("Find optimizations"),
					Zh ? TEXT("检查性能和可维护性，先列出有依据的优化建议，不修改工程。") : TEXT("Suggest evidence-based performance and maintenance improvements without editing."));
				Add(TEXT("Extend"), Zh ? TEXT("扩展功能…") : TEXT("Extend…"),
					Zh ? TEXT("保留现有行为，扩展以下功能（未说明时先询问我）：") : TEXT("Keep existing behavior and add this feature (ask if unspecified): "));
				Add(TEXT("Play"), Zh ? TEXT("只试玩并验收") : TEXT("Playtest only"),
					Zh ? TEXT("试玩验证选区相关行为，给出关键画面和实测结果，不修改工程。") : TEXT("Playtest related behavior and show key frames and results without editing."));
			}));
	}
}

static void Actors(UToolMenu* Menu)
{
	FCapture Capture(TEXT("Actor"));
	for (FSelectionIterator It(*GEditor->GetSelectedActors()); It; ++It)
	{
		const AActor* Actor = Cast<AActor>(*It);
		if (!IsValid(Actor))
		{
			continue;
		}
		if (auto Item = Capture.Add())
		{
			Item->SetStringField(TEXT("name"), Actor->GetName());
			Item->SetStringField(TEXT("label"), Actor->GetActorLabel());
			Item->SetStringField(TEXT("path"), Actor->GetPathName());
			Item->SetStringField(TEXT("actor_guid"), Actor->GetActorGuid().ToString());
			Item->SetStringField(TEXT("class"), Actor->GetClass()->GetPathName());
			if (const UObject* Source = Actor->GetClass()->ClassGeneratedBy)
			{
				Item->SetStringField(TEXT("blueprint"), Source->GetPathName());
			}
		}
	}
	AddEntry(Menu, Capture);
}

static void Materials(UToolMenu* Menu)
{
	const auto* Context = Menu->FindContext<UContentBrowserAssetContextMenuContext>();
	if (!Context)
	{
		return;
	}
	FCapture Capture(TEXT("Material"));
#if ENGINE_MAJOR_VERSION > 5 || ENGINE_MINOR_VERSION >= 1
	const TArray<FAssetData>& Selected = Context->SelectedAssets;
#else
	// 5.0 only exposes the already-loaded selected objects.
	TArray<FAssetData> Selected;
	for (const TWeakObjectPtr<UObject>& Object : Context->SelectedObjects)
	{
		if (Object.IsValid())
		{
			Selected.Emplace(Object.Get());
		}
	}
#endif
	for (const FAssetData& Asset : Selected)
	{
		const UClass* Class = Asset.GetClass();
		if (Class && (Class->IsChildOf(UMaterialInterface::StaticClass()) || Class->IsChildOf(UMaterialFunctionInterface::StaticClass())))
		{
			if (auto Item = Capture.Add())
			{
				Item->SetStringField(TEXT("name"), Asset.AssetName.ToString());
				Item->SetStringField(TEXT("path"), Asset.PackageName.ToString() + TEXT(".") + Asset.AssetName.ToString());
				Item->SetStringField(TEXT("class"), Class->GetName());
			}
		}
	}
	AddEntry(Menu, Capture);
}

// Material editors work on a transient preview. Resolve the actual edited asset.
static const UObject* MaterialAsset(const UMaterialGraph* Graph)
{
	auto* Editors = GEditor->GetEditorSubsystem<UAssetEditorSubsystem>();
	for (UObject* Asset : Editors->GetAllEditedAssets())
	{
		IAssetEditorInstance* Editor = Editors->FindEditorForAsset(Asset, false);
		if (Editor && Editor->GetEditorName() == TEXT("MaterialEditor")
			&& static_cast<IMaterialEditor*>(Editor)->GetMaterialInterface() == Graph->Material)
		{
			return Asset;
		}
	}
	const UObject* Source = Graph->MaterialFunction
		? static_cast<const UObject*>(Graph->MaterialFunction.Get())
		: static_cast<const UObject*>(Graph->Material.Get());
	return Source && !Source->HasAnyFlags(RF_Transient) && Source->GetOutermost() != GetTransientPackage() ? Source : nullptr;
}

static void DescribeNode(FJsonObject& Item, const UEdGraphNode* Node)
{
	Item.SetStringField(TEXT("graph"), Node->GetGraph()->GetName());
	// Material graph nodes are transient. Only the expression GUID survives reopening the editor.
	if (!Node->GetGraph()->IsA<UMaterialGraph>())
	{
		Item.SetStringField(TEXT("node_id"), Node->NodeGuid.ToString(EGuidFormats::DigitsWithHyphens));
	}
	Item.SetStringField(TEXT("class"), Node->GetClass()->GetName());
	Item.SetStringField(TEXT("title"), Node->GetNodeTitle(ENodeTitleType::ListView).ToString());
	Item.SetNumberField(TEXT("pos_x"), Node->NodePosX);
	Item.SetNumberField(TEXT("pos_y"), Node->NodePosY);
	if (Node->bHasCompilerMessage && !Item.HasField(TEXT("message")))
	{
		Item.SetStringField(TEXT("compiler_message"), Node->ErrorMsg.Left(2048));
		Item.SetBoolField(TEXT("compiler_message_truncated"), Node->ErrorMsg.Len() > 2048);
		Item.SetNumberField(TEXT("error_type"), Node->ErrorType);
	}
	if (const auto* MatNode = Cast<UMaterialGraphNode>(Node))
	{
		if (MatNode->MaterialExpression)
		{
			Item.SetStringField(TEXT("guid"), MatNode->MaterialExpression->GetMaterialExpressionId().ToString());
		}
	}
}

static void Nodes(UToolMenu* Menu)
{
	const auto* Context = Menu->FindContext<UGraphNodeContextMenuContext>();
	if (!Context || !Context->Node || !Context->Graph)
	{
		return;
	}
	const UEdGraph* Graph = Context->Graph;
	const auto* MatGraph = Cast<UMaterialGraph>(Graph);
	const UObject* Source = MatGraph ? MaterialAsset(MatGraph) : Graph->GetTypedOuter<UBlueprint>();
	if (!Source)
	{
		return;
	}
	FCapture Capture(MatGraph ? TEXT("Material node") : TEXT("Blueprint node"));
	Capture.Data->SetStringField(TEXT("asset"), Source->GetPathName());
	const UEdGraphNode* Clicked = Context->Node;
	DescribeNode(*Capture.Add(), Clicked);
	if (const auto Editor = SGraphEditor::FindGraphEditorForGraph(Graph))
	{
		const auto& Selected = Editor->GetSelectedNodes();
		if (Selected.Contains(Clicked))
		{
			for (UObject* Object : Selected)
			{
				const auto* Node = Cast<UEdGraphNode>(Object);
				if (Node && Node != Clicked && Node->GetGraph() == Graph)
				{
					if (auto Item = Capture.Add())
					{
						DescribeNode(*Item, Node);
					}
				}
			}
		}
	}
	AddEntry(Menu, Capture);
}

#if UAL_COMPILER_RESULTS_MENU
static TSharedPtr<FJsonObject> Diagnostics(const SMessageLogListing& Listing)
{
	const FString Name = Listing.GetName().ToString();
	if (!Name.EndsWith(TEXT("_CompilerResultsLog")) && Name != TEXT("BlueprintCompiler") && Name != TEXT("CompilerResultsLog"))
	{
		return nullptr;
	}
	FCapture Capture(TEXT("Compiler diagnostics"));
	for (const auto& Message : Listing.GetSelectedMessages())
	{
		if (Message->GetSeverity() > EMessageSeverity::Warning)
		{
			continue;
		}
		if (auto Item = Capture.Add())
		{
			const FString Text = Message->ToText().ToString();
			Item->SetStringField(TEXT("message"), Text.Left(2048));
			Item->SetBoolField(TEXT("message_truncated"), Text.Len() > 2048);
			Item->SetStringField(TEXT("severity"), Message->GetSeverity() == EMessageSeverity::Error ? TEXT("error") : TEXT("warning"));
			for (const auto& Token : Message->GetMessageTokens())
			{
				if (Token->GetType() == EMessageToken::EdGraph)
				{
					const auto& Link = static_cast<const FEdGraphToken&>(Token.Get());
					const UEdGraphNode* Node = Cast<UEdGraphNode>(Link.GetGraphObject());
					if (IsValid(Node) && Node->GetGraph())
					{
						DescribeNode(*Item, Node);
						if (const auto* BP = Node->GetTypedOuter<UBlueprint>())
						{
							Item->SetStringField(TEXT("asset"), BP->GetPathName());
						}
						if (const UEdGraphPin* Pin = Link.GetPin())
						{
							Item->SetStringField(TEXT("pin"), Pin->PinName.ToString());
						}
						break;
					}
				}
			}
		}
	}
	if (!Capture.Total)
	{
		return nullptr;
	}
	// Even plain-text diagnostics belong to a specific Blueprint compiler listing.
	for (UObject* Asset : GEditor->GetEditorSubsystem<UAssetEditorSubsystem>()->GetAllEditedAssets())
	{
		const UBlueprint* BP = Cast<UBlueprint>(Asset);
		if (BP && Name.StartsWith(BP->GetBlueprintGuid().ToString() + TEXT("_")))
		{
			Capture.Data->SetStringField(TEXT("asset"), BP->GetPathName());
			break;
		}
	}
	return Capture.Finish();
}

// Compiler Results has no ToolMenus extension point. Let Slate finish selecting
// the clicked row on mouse-up before reading it. Never consume the event or
// replace a context menu (e.g. Map Check) provided by the editor.
class FCompilerMenu : public IInputProcessor
{
	TWeakPtr<SMessageLogListing> Pending;
	FVector2D Position;
	TOptional<FVector2D> Press;

public:
	virtual bool HandleMouseButtonDownEvent(FSlateApplication&, const FPointerEvent& Event) override
	{
		if (Event.GetEffectingButton() == EKeys::RightMouseButton)
		{
			Press = Event.GetScreenSpacePosition();
		}
		return false;
	}

	virtual bool HandleMouseButtonUpEvent(FSlateApplication& App, const FPointerEvent& Event) override
	{
		if (Event.GetEffectingButton() != EKeys::RightMouseButton)
		{
			return false;
		}
		Pending.Reset();
		Position = Event.GetScreenSpacePosition();
		const bool bClick = Press.IsSet() && FVector2D::Distance(Press.GetValue(), Position) <= App.GetDragTriggerDistance();
		Press.Reset();
		if (!bClick)
		{
			return false;
		}
		const FWidgetPath Path = App.LocateWindowUnderMouse(Position, App.GetInteractiveTopLevelWindows());
		bool bRow = false;
		for (int32 Index = Path.Widgets.Num() - 1; Index >= 0; --Index)
		{
			const auto& Widget = Path.Widgets[Index].Widget;
			if (Widget->GetType() == TEXT("SMessageLogMessageListRow"))
			{
				bRow = true;
			}
			else if (bRow && Widget->GetType() == TEXT("SMessageLogListing"))
			{
				Pending = StaticCastSharedRef<SMessageLogListing>(Widget);
				break;
			}
		}
		return false;
	}

	virtual void Tick(float, FSlateApplication& App, TSharedRef<ICursor>) override
	{
		if (const auto Log = Pending.Pin())
		{
			Pending.Reset();
			if (!App.AnyMenusVisible())
			{
				if (const auto Data = Diagnostics(*Log))
				{
					FMenuBuilder Menu(true, nullptr);
					Menu.AddMenuEntry(Label(), Tooltip(), FSlateIcon(), Action(Data.ToSharedRef()));
					Menu.AddMenuEntry(FText::FromString(IsChinese() ? TEXT("用 Codex 修复并验证") : TEXT("Fix and verify with Codex")),
						FText::FromString(FixRequest()), FSlateIcon(), Action(Data.ToSharedRef(), FixRequest()));
					App.PushMenu(Log.ToSharedRef(), FWidgetPath(), Menu.MakeWidget(), Position, FPopupTransitionEffect::ContextMenu);
				}
			}
		}
	}
};

static TSharedPtr<FCompilerMenu> CompilerMenu;
#endif

void RegisterMenus()
{
	auto* Menus = UToolMenus::Get();
	Menus->ExtendMenu(TEXT("LevelEditor.ActorContextMenu"))->AddDynamicSection(
		TEXT("UALCodexActors"), FNewToolMenuDelegate::CreateStatic(&Actors));
	Menus->ExtendMenu(TEXT("ContentBrowser.AssetContextMenu"))->AddDynamicSection(
		TEXT("UALCodexMaterials"), FNewToolMenuDelegate::CreateStatic(&Materials));
	Menus->ExtendMenu(UEdGraphSchema::GetContextMenuName(UEdGraphSchema::StaticClass()))->AddDynamicSection(
		TEXT("UALCodexNodes"), FNewToolMenuDelegate::CreateStatic(&Nodes));
#if UAL_COMPILER_RESULTS_MENU
	if (!CompilerMenu && FSlateApplication::IsInitialized())
	{
		CompilerMenu = MakeShared<FCompilerMenu>();
		FSlateApplication::Get().RegisterInputPreProcessor(CompilerMenu);
	}
#endif
}

void Shutdown()
{
#if UAL_COMPILER_RESULTS_MENU
	if (CompilerMenu && FSlateApplication::IsInitialized())
	{
		FSlateApplication::Get().UnregisterInputPreProcessor(CompilerMenu);
	}
	CompilerMenu.Reset();
#endif
	Recent.Reset();
}

#if WITH_DEV_AUTOMATION_TESTS
IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUALCodexSnapshotTest, "UnrealAgentLink.Codex.SelectionSnapshot",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUALCodexSnapshotTest::RunTest(const FString& Parameters)
{
	TGuardValue<TArray<FSnapshot>> PreserveHistory(Recent, TArray<FSnapshot>());
	FCapture Capture(TEXT("Actor"));
	Capture.Data->SetStringField(TEXT("project"), TEXT("D:/门 & Bench/Door.uproject"));
	for (int32 Index = 0; Index <= MaxItems; ++Index)
	{
		if (auto Item = Capture.Add())
		{
			Item->SetStringField(TEXT("label"), TEXT("PrivateActorName"));
		}
	}
	const FSnapshot Data = Capture.Finish();
	const FString Link = MakeLink(Data);
	const FString Id = Recent.Last()->GetStringField(TEXT("handoff_id"));
	TestTrue(TEXT("Encoded workspace, including non-ASCII and query delimiters"),
		Link.StartsWith(TEXT("codex://new?path=")) && Link.Contains(TEXT("%E9%97%A8%20%26%20Bench&prompt=")));
	TestTrue(TEXT("Bound plugin and selection lookup"), Link.Contains(TEXT("uebox%40unreal-box-local"))
		&& Link.Contains(TEXT("ue_get_selection")) && Link.Contains(Id));
	TestFalse(TEXT("No actor data in URL"), Link.Contains(TEXT("PrivateActorName")));
	const FString Fix = MakeLink(Data, FixRequest());
	TestTrue(TEXT("Action includes encoded request and a distinct snapshot"),
		Fix.EndsWith(FGenericPlatformHttp::UrlEncode(FixRequest())) && !Fix.Contains(Id)
		&& Fix.Contains(Recent.Last()->GetStringField(TEXT("handoff_id"))) && !Fix.Contains(TEXT("PrivateActorName")));
	const auto Stored = FindSnapshot(Id);
	if (!TestTrue(TEXT("Snapshot available"), Stored.IsValid())) return false;
	TestTrue(TEXT("Selection truncation is explicit"), Stored->GetBoolField(TEXT("truncated")));
	TestEqual(TEXT("Original count"), Stored->GetIntegerField(TEXT("total")), MaxItems + 1);
	TestEqual(TEXT("Bounded payload"), Stored->GetArrayField(TEXT("items")).Num(), MaxItems);
	for (int32 Index = 0; Index < MaxSnapshots; ++Index)
	{
		MakeLink(Data);
	}
	TestFalse(TEXT("Old snapshots expire even after repeated sends"), FindSnapshot(Id).IsValid());
	TestEqual(TEXT("Bounded history"), Recent.Num(), MaxSnapshots);
	return true;
}
#endif
}
