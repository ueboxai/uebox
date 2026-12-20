#include "UAL_BlueprintChanges.h"

#include "UAL_AgentUndo.h"
#include "UAL_CommandUtils.h"
#include "UAL_TouchedPackages.h"
#include "Components/ActorComponent.h"
#include "Dom/JsonObject.h"
#include "EdGraph/EdGraph.h"
#include "EdGraph/EdGraphNode.h"
#include "EdGraph/EdGraphPin.h"
#include "Editor.h"
#include "Engine/Blueprint.h"
#include "Engine/SCS_Node.h"
#include "Engine/SimpleConstructionScript.h"
#include "Kismet2/KismetEditorUtilities.h"
#include "Misc/AutomationTest.h"
#include "Misc/SecureHash.h"
#include "UObject/Package.h"
#include "UObject/UnrealType.h"

namespace UALBlueprintHistory
{
using FState = TMap<FString, FString>;
constexpr int32 MaxRecords = 32;
constexpr int32 MaxRows = 512;
constexpr int32 PageSize = 25;

struct FRecord
{
	FString Id = FGuid::NewGuid().ToString(EGuidFormats::Digits);
	FString Time = FDateTime::UtcNow().ToIso8601();
	FString Package;
	FString Action;
	TWeakObjectPtr<UBlueprint> Asset;
	FGuid Transaction;
	FString Before;
	FString After;
	// A compile can replace the class default object originally captured by UE's
	// transaction. Only retain the defaults actually changed by this command.
	FState DefaultValues;
	TArray<TSharedPtr<FJsonValue>> Rows;
	int32 Total = 0;
	bool bRestored = false;
	bool bExternalEdit = false;
};

static TArray<FRecord> History;
static FDelegateHandle ModifiedHandle;

static FString PinType(const FEdGraphPinType& Type)
{
	const UObject* Subtype = Type.PinSubCategoryObject.Get();
	return FString::Printf(TEXT("%s/%s/%s/%d"), *Type.PinCategory.ToString(), *Type.PinSubCategory.ToString(),
		Subtype ? *Subtype->GetPathName() : TEXT(""), static_cast<int32>(Type.ContainerType));
}

static void Properties(FState& State, UObject* Object, const FString& Prefix)
{
	if (!Object) return;
	for (TFieldIterator<FProperty> It(Object->GetClass()); It; ++It)
	{
		FProperty* Prop = *It;
		if (!Prop->HasAnyPropertyFlags(CPF_Edit | CPF_BlueprintVisible) ||
			Prop->HasAnyPropertyFlags(CPF_Transient | CPF_Deprecated | CPF_SkipSerialization)) continue;
		for (int32 Index = 0; Index < Prop->ArrayDim; ++Index)
		{
			FString Value;
			Prop->ExportText_InContainer(Index, Value, Object, nullptr, Object, PPF_None);
			const FString Suffix = Prop->ArrayDim == 1 ? FString() : FString::Printf(TEXT("[%d]"), Index);
			State.Add(TEXT("property:") + Prefix + TEXT(".") + Prop->GetName() + Suffix, MoveTemp(Value));
		}
	}
}

static FString NodeKey(const UEdGraphNode* Node)
{
	return Node->GetGraph()->GetName() + TEXT("/") + Node->NodeGuid.ToString(EGuidFormats::DigitsWithHyphens);
}

static FState Capture(UBlueprint* BP)
{
	FState State;
	State.Add(TEXT("class:parent"), GetPathNameSafe(BP->ParentClass));
	for (const FBPVariableDescription& Var : BP->NewVariables)
	{
		State.Add(TEXT("variable:") + Var.VarName.ToString(), PinType(Var.VarType) + TEXT(" ") + LexToString(Var.PropertyFlags));
		for (const auto& Meta : Var.MetaDataArray)
		{
			State.Add(TEXT("metadata:") + Var.VarName.ToString() + TEXT(".") + Meta.DataKey.ToString(), Meta.DataValue);
		}
	}
	if (BP->GeneratedClass)
	{
		UObject* Defaults = BP->GeneratedClass->GetDefaultObject();
		Properties(State, Defaults, TEXT("defaults"));
		TArray<UObject*> Components;
		Defaults->GetDefaultSubobjects(Components);
		for (UObject* Part : Components)
		{
			if (IsValid(Part) && Part->IsA<UActorComponent>()) Properties(State, Part, TEXT("component/") + Part->GetName());
		}
	}
	if (BP->SimpleConstructionScript)
	{
		for (USCS_Node* Node : BP->SimpleConstructionScript->GetAllNodes())
		{
			if (!Node || !Node->ComponentTemplate) continue;
			const FString Name = Node->GetVariableName().ToString();
			State.Add(TEXT("component:") + Name, Node->ComponentTemplate->GetClass()->GetPathName());
			Properties(State, Node->ComponentTemplate, TEXT("component/") + Name);
		}
	}
	TArray<UEdGraph*> Graphs;
	BP->GetAllGraphs(Graphs);
	for (UEdGraph* Graph : Graphs)
	{
		if (!IsValid(Graph)) continue;
		State.Add(TEXT("graph:") + Graph->GetName(), Graph->GetClass()->GetName());
		for (UEdGraphNode* Node : Graph->Nodes)
		{
			if (!IsValid(Node)) continue;
			const FString Key = NodeKey(Node);
			State.Add(TEXT("node:") + Key, Node->GetClass()->GetName() + TEXT(" ") + Node->GetNodeTitle(ENodeTitleType::ListView).ToString());
			State.Add(TEXT("layout:") + Key, FString::Printf(TEXT("%d,%d %dx%d"), Node->NodePosX, Node->NodePosY, Node->NodeWidth, Node->NodeHeight));
			if (!Node->NodeComment.IsEmpty()) State.Add(TEXT("comment:") + Key, Node->NodeComment);
			for (const UEdGraphPin* Pin : Node->Pins)
			{
				if (!Pin) continue;
				const FString Address = Key + TEXT(".") + Pin->PinName.ToString();
				const bool bOutput = Pin->Direction == EGPD_Output;
				const FString Value = Pin->GetDefaultAsString();
				State.Add((bOutput ? TEXT("output:") : TEXT("input:")) + Address, PinType(Pin->PinType) + TEXT(" ") + Value);
				if (!bOutput) continue;
				for (const UEdGraphPin* Target : Pin->LinkedTo)
				{
					if (!Target || !Target->GetOwningNode() || !Target->GetOwningNode()->GetGraph()) continue;
					const FString To = NodeKey(Target->GetOwningNode()) + TEXT(".") + Target->PinName.ToString();
					State.Add(TEXT("link:") + Address + TEXT(" -> ") + To, TEXT("connected"));
				}
			}
		}
	}
	return State;
}

// Hash full, length-delimited fields. Preview clipping and pagination must never
// make two distinct editor states compare equal at restore time.
static FString Digest(const FState& State)
{
	TArray<FString> Keys;
	State.GetKeys(Keys);
	Keys.Sort();
	FSHA1 Hash;
	auto Append = [&Hash](const FString& Value)
	{
		const int32 Size = Value.Len() * sizeof(TCHAR);
		Hash.Update(reinterpret_cast<const uint8*>(&Size), sizeof(Size));
		if (Size) Hash.Update(reinterpret_cast<const uint8*>(*Value), Size);
	};
	for (const FString& Key : Keys)
	{
		Append(Key);
		Append(State.FindChecked(Key));
	}
	Hash.Final();
	uint8 Bytes[20];
	Hash.GetHash(Bytes);
	return BytesToHex(Bytes, sizeof(Bytes));
}

static void Compare(const FState& Before, const FState& After, FRecord& Record)
{
	TArray<FString> Keys;
	for (const auto& Pair : Before)
	{
		const FString* Now = After.Find(Pair.Key);
		if (!Now || !Now->Equals(Pair.Value, ESearchCase::CaseSensitive)) Keys.Add(Pair.Key);
	}
	for (const auto& Pair : After)
	{
		if (!Before.Contains(Pair.Key)) Keys.Add(Pair.Key);
	}
	// Show edits to nodes, wires and properties before individual pins and layout noise.
	auto Rank = [](const FString& Key)
	{
		if (Key.StartsWith(TEXT("layout:"))) return 2;
		return Key.StartsWith(TEXT("input:")) || Key.StartsWith(TEXT("output:")) ? 1 : 0;
	};
	Keys.Sort([&Rank](const FString& A, const FString& B)
	{
		return Rank(A) == Rank(B) ? A < B : Rank(A) < Rank(B);
	});
	Record.Total = Keys.Num();
	for (const FString& Key : Keys)
	{
		if (Record.Rows.Num() == MaxRows) break;
		FString Kind, Target;
		Key.Split(TEXT(":"), &Kind, &Target);
		const FString* Old = Before.Find(Key);
		const FString* New = After.Find(Key);
		auto Row = MakeShared<FJsonObject>();
		Row->SetStringField(TEXT("kind"), Kind);
		Row->SetStringField(TEXT("target"), Target);
		Row->SetStringField(TEXT("change"), !Old ? TEXT("added") : !New ? TEXT("removed") : TEXT("changed"));
		if (Old) Row->SetStringField(TEXT("before"), Old->Left(512));
		if (New) Row->SetStringField(TEXT("after"), New->Left(512));
		if ((Old && Old->Len() > 512) || (New && New->Len() > 512)) Row->SetBoolField(TEXT("truncated"), true);
		Record.Rows.Add(MakeShared<FJsonValueObject>(Row));
	}
}

static void OnModified(UObject* Object)
{
	// Compiling and undoing can modify objects after the transaction has closed.
	// The enclosing command, unlike the transaction, spans those operations too.
	if (!IsInGameThread() || !Object || History.IsEmpty() || FUAL_TouchedPackages::IsInCommandScope()) return;
	const UPackage* Package = Object->GetOutermost();
	for (FRecord& Record : History)
	{
		if (Record.Asset.IsValid() && Record.Asset->GetOutermost() == Package) Record.bExternalEdit = true;
	}
}

static FString Blocked(const FRecord& Record)
{
	if (Record.bRestored) return TEXT("Already restored / 该记录已恢复");
	if (!Record.Transaction.IsValid()) return TEXT("No isolated undo transaction / 此操作没有独立可恢复的事务");
	if (Record.bExternalEdit) return TEXT("Manual edit detected / 蓝图有后续人工修改，已保护");
	if (!Record.Asset.IsValid() || Record.Asset->GetOutermost()->GetName() != Record.Package)
		return TEXT("Asset unloaded or renamed / 资产已卸载或改名");
	if (GEditor->PlayWorld || GIsTransacting || GEditor->IsTransactionActive())
		return TEXT("Editor busy / 请先结束试玩或当前编辑操作");
	if (FUAL_AgentUndo::TopTransactionFor(Record.Package) != Record.Transaction)
		return TEXT("Undo history changed / 该笔操作不在撤销栈顶，不能跨过其他修改");
	if (Digest(Capture(Record.Asset.Get())) != Record.After)
		return TEXT("Blueprint changed / 蓝图当前状态已改变，拒绝覆盖");
	return FString();
}

static void Query(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	FString Id, Package;
	Payload->TryGetStringField(TEXT("change_id"), Id);
	Payload->TryGetStringField(TEXT("blueprint_path"), Package);
	bool bSummary = false;
	Payload->TryGetBoolField(TEXT("summary"), bSummary);
	int32 Offset = 0;
	Payload->TryGetNumberField(TEXT("offset"), Offset);
	Offset = FMath::Clamp(Offset, 0, MaxRows);
	auto Result = MakeShared<FJsonObject>();
	TArray<TSharedPtr<FJsonValue>> Entries;
	for (int32 Index = History.Num() - 1; Index >= 0; --Index)
	{
		const FRecord& Record = History[Index];
		if ((!Id.IsEmpty() && Record.Id != Id) || (!Package.IsEmpty() && Record.Package != Package)) continue;
		auto Entry = MakeShared<FJsonObject>();
		Entry->SetStringField(TEXT("change_id"), Record.Id);
		Entry->SetStringField(TEXT("blueprint_path"), Record.Package);
		Entry->SetStringField(TEXT("action"), Record.Action);
		Entry->SetStringField(TEXT("time"), Record.Time);
		Entry->SetNumberField(TEXT("total"), Record.Total);
		Entry->SetBoolField(TEXT("restored"), Record.bRestored);
		if (bSummary)
		{
			auto Counts = MakeShared<FJsonObject>();
			for (const auto& Row : Record.Rows)
			{
				const auto& Item = Row->AsObject();
				const FString Key = Item->GetStringField(TEXT("kind")) + TEXT(".") + Item->GetStringField(TEXT("change"));
				int32 Count = 0;
				Counts->TryGetNumberField(Key, Count);
				Counts->SetNumberField(Key, Count + 1);
			}
			Entry->SetObjectField(TEXT("counts"), Counts);
			Entry->SetBoolField(TEXT("truncated"), Record.Total > Record.Rows.Num());
		}
		if (!Entries.Num())
		{
			const FString Reason = Blocked(Record);
			Entry->SetBoolField(TEXT("can_restore"), Reason.IsEmpty());
			if (Reason.Len()) Entry->SetStringField(TEXT("blocked_reason"), Reason);
			if (!bSummary)
			{
				TArray<TSharedPtr<FJsonValue>> Page;
				const int32 End = FMath::Min(Offset + PageSize, Record.Rows.Num());
				for (int32 Row = Offset; Row < End; ++Row) Page.Add(Record.Rows[Row]);
				Entry->SetArrayField(TEXT("diff"), Page);
				Entry->SetBoolField(TEXT("truncated"), Record.Total > Record.Rows.Num());
				if (End < Record.Rows.Num()) Entry->SetNumberField(TEXT("next_offset"), End);
			}
		}
		Entries.Add(MakeShared<FJsonValueObject>(Entry));
	}
	if (!Id.IsEmpty() && !Entries.Num())
	{
		UAL_CommandUtils::SendError(RequestId, 404, TEXT("Change unavailable in this editor / 当前编辑器没有这条记录，请重新查询"));
		return;
	}
	Result->SetArrayField(TEXT("changes"), Entries);
	UAL_CommandUtils::SendResponse(RequestId, 200, Result);
}

static void RestoreReinstancedDefaults(const FRecord& Record, UBlueprint* BP)
{
	if (Record.DefaultValues.IsEmpty() || !BP->GeneratedClass) return;
	UObject* Defaults = BP->GeneratedClass->GetDefaultObject();
	FState Current = Capture(BP);
	if (Digest(Current) == Record.Before) return;
	TMap<FProperty*, FString> Pending;
	for (const auto& Pair : Record.DefaultValues)
	{
		FString* Value = Current.Find(Pair.Key);
		if (!Value || Value->Equals(Pair.Value, ESearchCase::CaseSensitive)) continue;
		const FString Name = Pair.Key.RightChop(FCString::Strlen(TEXT("property:defaults.")));
		FProperty* Property = Defaults->GetClass()->FindPropertyByName(*Name);
		if (!Property || Property->ArrayDim != 1) return;
		Pending.Add(Property, Pair.Value);
		*Value = Pair.Value;
	}
	// Do not try to fix up a partial graph undo or any unrelated differences.
	if (Pending.IsEmpty() || Digest(Current) != Record.Before) return;
	for (const auto& Pair : Pending)
	{
		FProperty* Property = Pair.Key;
		void* Address = Property->ContainerPtrToValuePtr<void>(Defaults);
		if (FStrProperty* String = CastField<FStrProperty>(Property))
		{
			String->SetPropertyValue(Address, Pair.Value);
		}
#if ENGINE_MAJOR_VERSION > 5 || ENGINE_MINOR_VERSION >= 1
		else if (!Property->ImportText_Direct(*Pair.Value, Address, Defaults, PPF_None))
#else
		else if (!Property->ImportText(*Pair.Value, Address, PPF_None, Defaults))
#endif
		{
			return;
		}
	}
	FKismetEditorUtilities::CompileBlueprint(BP, EBlueprintCompileOptions::SkipSave);
}

static void Restore(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	FString Id;
	Payload->TryGetStringField(TEXT("change_id"), Id);
	FRecord* Record = History.FindByPredicate([&Id](const FRecord& R) { return R.Id == Id; });
	if (!Record)
	{
		UAL_CommandUtils::SendError(RequestId, 404, TEXT("Unknown change_id / 请先查询本工程的修改记录"));
		return;
	}
	const FString Reason = Blocked(*Record);
	if (!Reason.IsEmpty())
	{
		UAL_CommandUtils::SendError(RequestId, 409, Reason);
		return;
	}
	TArray<FString> Titles;
	FUAL_AgentUndo::FTouched Touched;
	FString Error;
	const int32 Applied = FUAL_AgentUndo::Undo(1, Titles, Touched, Error);
	if (Applied == 1 && Record->Asset.IsValid())
	{
		RestoreReinstancedDefaults(*Record, Record->Asset.Get());
		// Undo restores the old dirty flag too. The command may have saved its
		// result since then, so the recovered in-memory state needs an explicit save.
		Record->Asset->MarkPackageDirty();
		FUAL_TouchedPackages::Touch(Record->Asset->GetOutermost());
	}
	if (Applied != 1 || !Record->Asset.IsValid() || Digest(Capture(Record->Asset.Get())) != Record->Before)
	{
		UAL_CommandUtils::SendError(RequestId, 409, Error.IsEmpty()
			? TEXT("Undo could not verify original values / 撤销后未核实原始状态，请检查当前蓝图，勿重复撤销") : Error);
		return;
	}
	Record->bRestored = true;
	auto Result = MakeShared<FJsonObject>();
	Result->SetStringField(TEXT("change_id"), Record->Id);
	Result->SetStringField(TEXT("blueprint_path"), Record->Asset->GetOutermost()->GetName());
	Result->SetBoolField(TEXT("restored"), true);
	Result->SetBoolField(TEXT("dirty"), Record->Asset->GetOutermost()->IsDirty());
	UAL_CommandUtils::SendResponse(RequestId, 200, Result);
}
}

FUAL_BlueprintChange::FUAL_BlueprintChange(UBlueprint* InBlueprint, const TCHAR* InAction)
	: Blueprint(InBlueprint), Action(InAction), Before(UALBlueprintHistory::Capture(InBlueprint)),
	  UndoDepth(FUAL_AgentUndo::UndoableCount())
{
}

FUAL_BlueprintChange::~FUAL_BlueprintChange()
{
	using namespace UALBlueprintHistory;
	if (!Blueprint.IsValid()) return;
	const FState After = Capture(Blueprint.Get());
	FRecord Record;
	Compare(Before, After, Record);
	if (!Record.Total) return;
	Record.Package = Blueprint->GetOutermost()->GetName();
	Record.Asset = Blueprint;
	Record.Action = Action;
	Record.Before = Digest(Before);
	Record.After = Digest(After);
	if (Action == TEXT("set_property"))
	{
		for (const auto& Pair : Before)
		{
			if (!Pair.Key.StartsWith(TEXT("property:defaults."))) continue;
			const FString* Current = After.Find(Pair.Key);
			if (Current && !Current->Equals(Pair.Value, ESearchCase::CaseSensitive))
				Record.DefaultValues.Add(Pair.Key, Pair.Value);
		}
	}
	if (FUAL_AgentUndo::UndoableCount() == UndoDepth + 1)
	{
		Record.Transaction = FUAL_AgentUndo::TopTransactionFor(Record.Package);
	}
	if (History.Num() >= MaxRecords) History.RemoveAt(0);
	History.Add(MoveTemp(Record));
}

void FUAL_BlueprintChange::RegisterCommands(TMap<FString, TFunction<void(const TSharedPtr<FJsonObject>&, const FString)>>& Commands)
{
	using namespace UALBlueprintHistory;
	Commands.Add(TEXT("blueprint.changes"), &Query);
	Commands.Add(TEXT("blueprint.restore_change"), &Restore);
	if (!ModifiedHandle.IsValid()) ModifiedHandle = FCoreUObjectDelegates::OnObjectModified.AddStatic(&OnModified);
}

void FUAL_BlueprintChange::Shutdown()
{
	using namespace UALBlueprintHistory;
	FCoreUObjectDelegates::OnObjectModified.Remove(ModifiedHandle);
	ModifiedHandle.Reset();
	History.Reset();
}

#if WITH_DEV_AUTOMATION_TESTS
IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUALBlueprintChangeTest, "UnrealAgentLink.Blueprint.ChangeHistory",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUALBlueprintChangeTest::RunTest(const FString& Parameters)
{
	using namespace UALBlueprintHistory;
	FState Before;
	Before.Add(TEXT("node:EventGraph/A"), TEXT("Branch"));
	Before.Add(TEXT("link:A.then -> B.execute"), TEXT("connected"));
	Before.Add(TEXT("property:defaults.Prompt"), TEXT("E"));
	FState After;
	After.Add(TEXT("property:defaults.Prompt"), TEXT("E"));
	After.Add(TEXT("link:A.then -> B.execute"), TEXT("connected"));
	After.Add(TEXT("node:EventGraph/A"), TEXT("Branch"));
	TestEqual(TEXT("Order does not matter"), Digest(After), Digest(Before));
	After.Remove(TEXT("link:A.then -> B.execute"));
	After.Add(TEXT("link:A.then -> C.execute"), TEXT("connected"));
	After.Add(TEXT("node:EventGraph/C"), TEXT("PrintString"));
	After.Add(TEXT("property:defaults.Prompt"), TEXT("e"));
	FRecord Diff;
	Compare(Before, After, Diff);
	TestEqual(TEXT("Rewiring plus node addition and case-sensitive property change"), Diff.Total, 4);
	TestFalse(TEXT("An untracked transaction is never restorable"), Blocked(Diff).IsEmpty());
	Diff.Transaction = FGuid::NewGuid();
	Diff.bExternalEdit = true;
	TestTrue(TEXT("Editor edits protect the asset"), Blocked(Diff).Contains(TEXT("Manual edit")));
	const FString Prefix = FString::ChrN(520, 'A');
	Before.Add(TEXT("property:defaults.Prompt"), Prefix + TEXT("1"));
	After = Before;
	After.Add(TEXT("property:defaults.Prompt"), Prefix + TEXT("2"));
	FRecord Long;
	Compare(Before, After, Long);
	TestTrue(TEXT("Preview truncation is explicit"), Long.Rows.Num() == 1 && Long.Rows[0]->AsObject()->GetBoolField(TEXT("truncated")));
	TestTrue(TEXT("Conflict guard checks beyond the preview"), Digest(Before) != Digest(After));
	return true;
}
#endif
